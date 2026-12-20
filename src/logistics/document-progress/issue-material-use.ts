import { Prisma } from '@prisma/client';

import { ERROR_CODE } from '../../common/errors';
import { COUNTED_CONSUMPTION } from '../../core/lot/counted-consumption';

type Db = Pick<Prisma.TransactionClient, '$queryRaw' | 'material_consumption'>;

/** 출고한 자재를 이미 썼거나 옮겼는가 — 그 뒤 출고를 취소하면 없는 자재가 재고로 되살아난다(사용자 결정 2026-12-20). */
export interface IssueMaterialUse {
  /** 최종 마감된 W/O 의 출고 — 소모가 확정돼 ERP 로 간다. 되돌릴 길이 없다. */
  finalized: boolean;
  /** 반납·폐기(퍼지)·이관이 있다 — 출고한 양이 그대로 남아 있지 않다. */
  moved: boolean;
  /** 취소 안 된 투입. 투입을 먼저 취소하면 풀린다. */
  consumptions: { material_consumption_id: bigint; consumption_no: string; input_qty: Prisma.Decimal }[];
}

export const NO_MATERIAL_USE: IssueMaterialUse = { finalized: false, moved: false, consumptions: [] };

export const MATERIAL_USE_MESSAGES = {
  FINALIZED: '최종 마감된 작업지시의 출고는 취소할 수 없습니다.',
  MOVED: '반납·폐기·이관한 자재가 있어 출고를 취소할 수 없습니다. 남은 자재는 반납으로 돌리세요.',
  CONSUMED: '이미 투입한 자재가 있어 출고를 취소할 수 없습니다. 투입을 먼저 취소하세요.',
} as const;

/** 투입만 먼저 취소해 풀 수 있다 — 후속 목록에 실리는 것도 투입뿐이다. */
export const MATERIAL_USE_CODE = {
  FINALIZED: ERROR_CODE.STATE_LOCKED, MOVED: ERROR_CODE.STATE_LOCKED, CONSUMED: ERROR_CODE.SUCCESSOR_EXISTS,
} as const;

/**
 * 출고 → 지시서 → W/O 로 찾는다. LOT 만으로 세지 않는다 — 반납됐다가 다른 W/O 로 다시 나간 LOT 은 앞 W/O 의 기록이 이 출고를
 * 막으면 안 된다. 이관받은 W/O 는 따라가지 않는다 — 살아 있는 이관 자체가 막는다.
 */
export async function issueMaterialUse(db: Db, issueId: bigint): Promise<IssueMaterialUse> {
  const [held] = await db.$queryRaw<{ work_order_id: bigint; lot_ids: bigint[]; finalized: boolean; moved: boolean }[]>`
    SELECT r.work_order_id, l.lot_ids,
           EXISTS (SELECT 1 FROM production.work_order_final_close f WHERE f.work_order_id = r.work_order_id) AS finalized,
           (EXISTS (SELECT 1 FROM production.material_return_line m
                      JOIN logistics.goods_issue_line gil ON gil.goods_issue_line_id = m.goods_issue_line_id
                     WHERE gil.goods_issue_id = gi.goods_issue_id)
            OR EXISTS (SELECT 1 FROM production.work_order_close_adjustment a
                        WHERE a.work_order_id = r.work_order_id AND a.lot_id = ANY(l.lot_ids) AND a.cancelled_at IS NULL
                          AND a.kind_code IN ('FIELD_RETURN', 'SCRAP', 'TRANSFER'))
            OR EXISTS (SELECT 1 FROM production.material_purge p
                        WHERE p.work_order_id = r.work_order_id AND p.lot_id = ANY(l.lot_ids) AND p.cancelled_at IS NULL)) AS moved
      FROM logistics.goods_issue gi
      JOIN logistics.picking_order po ON gi.source_document_type_code = 'PICKING_ORDER' AND po.picking_order_id = gi.source_document_id
      JOIN logistics.material_issue_request r
        ON po.source_document_type_code = 'MATERIAL_ISSUE_REQUEST' AND r.material_issue_request_id = po.source_document_id
      CROSS JOIN LATERAL (SELECT COALESCE(array_agg(lot_id), '{}') AS lot_ids FROM logistics.goods_issue_line WHERE goods_issue_id = gi.goods_issue_id) l
     WHERE gi.goods_issue_id = ${issueId} AND r.request_type_code = 'WORK_ORDER' AND r.work_order_id IS NOT NULL`;
  if (held === undefined) return NO_MATERIAL_USE;
  const consumptions = await db.material_consumption.findMany({
    where: { work_order_id: held.work_order_id, lot_id: { in: held.lot_ids }, ...COUNTED_CONSUMPTION },
    select: { material_consumption_id: true, consumption_no: true, input_qty: true },
    orderBy: { material_consumption_id: 'asc' },
  });
  return { finalized: held.finalized, moved: held.moved, consumptions };
}
