import { Prisma } from '@prisma/client';

import { COUNTED_CONSUMPTION } from '../../core/lot/counted-consumption';

type Db = Pick<Prisma.TransactionClient, '$queryRaw' | 'work_order_final_close' | 'material_consumption' | 'goods_issue_line'>;

/** 출고한 자재를 이미 썼는가 — 쓴 뒤 출고를 취소하면 없는 자재가 재고로 되살아난다(사용자 결정 2026-12-20). */
export interface IssueMaterialUse {
  /** 최종 마감된 W/O 의 출고 — 소모가 확정돼 ERP 로 간다. 되돌릴 길이 없다. */
  finalized: boolean;
  /** 취소 안 된 투입. 투입을 먼저 취소하면 풀린다. */
  consumptions: { material_consumption_id: bigint; consumption_no: string; input_qty: Prisma.Decimal }[];
}

export const MATERIAL_USE_MESSAGES = {
  FINALIZED: '최종 마감된 작업지시의 출고는 취소할 수 없습니다.',
  CONSUMED: '이미 투입한 자재가 있어 출고를 취소할 수 없습니다. 투입을 먼저 취소하세요.',
} as const;

/**
 * 출고 → 지시서 → W/O 로 찾고, 그 LOT 을 이관받은 W/O 까지 따라간다 — 받은 W/O 가 써도 쓴 자재다.
 * LOT 만으로 세지 않는다 — 반납됐다가 다른 W/O 로 다시 나간 LOT 은 앞 W/O 의 투입이 이 출고를 막으면 안 된다.
 */
export async function issueMaterialUse(db: Db, issueId: bigint): Promise<IssueMaterialUse> {
  const held = await db.$queryRaw<{ work_order_id: bigint }[]>`
    WITH RECURSIVE held(work_order_id) AS (
      SELECT r.work_order_id
        FROM logistics.goods_issue gi
        JOIN logistics.picking_order po ON gi.source_document_type_code = 'PICKING_ORDER' AND po.picking_order_id = gi.source_document_id
        JOIN logistics.material_issue_request r
          ON po.source_document_type_code = 'MATERIAL_ISSUE_REQUEST' AND r.material_issue_request_id = po.source_document_id
       WHERE gi.goods_issue_id = ${issueId} AND r.request_type_code = 'WORK_ORDER' AND r.work_order_id IS NOT NULL
      UNION
      SELECT t.to_work_order_id
        FROM held h
        JOIN production.work_order_close_adjustment t ON t.work_order_id = h.work_order_id
       WHERE t.kind_code = 'TRANSFER' AND t.cancelled_at IS NULL AND t.to_work_order_id IS NOT NULL
         AND t.lot_id IN (SELECT lot_id FROM logistics.goods_issue_line WHERE goods_issue_id = ${issueId})
    )
    SELECT work_order_id FROM held`;
  if (held.length === 0) return { finalized: false, consumptions: [] };
  const workOrderIds = held.map((row) => row.work_order_id);
  const finalized = (await db.work_order_final_close.count({ where: { work_order_id: { in: workOrderIds } } })) > 0;
  const lots = await db.goods_issue_line.findMany({ where: { goods_issue_id: issueId }, select: { lot_id: true } });
  const consumptions = await db.material_consumption.findMany({
    where: { work_order_id: { in: workOrderIds }, lot_id: { in: lots.map((line) => line.lot_id) }, ...COUNTED_CONSUMPTION },
    select: { material_consumption_id: true, consumption_no: true, input_qty: true },
    orderBy: { material_consumption_id: 'asc' },
  });
  return { finalized, consumptions };
}
