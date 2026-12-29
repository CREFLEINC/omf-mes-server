import { Prisma } from '@prisma/client';

import { ERROR_CODE } from '../../common/errors';
import { COUNTED_CONSUMPTION } from '../../core/lot/counted-consumption';

type Db = Pick<Prisma.TransactionClient, '$queryRaw' | 'material_consumption'>;

type LockedUse = 'FINALIZED' | 'PRODUCED' | 'MOVED' | 'CONFIRMED';

/** 출고한 자재를 이미 썼거나 옮겼는가 — 그 뒤 출고를 취소하면 없는 자재가 재고로 되살아난다(사용자 결정 2026-12-20). */
export interface IssueMaterialUse {
  /** 앞선 사유 하나. 최종 마감 → 실적 → 반납·폐기·이관 → 투입 확인·채움. */
  locked?: LockedUse;
  /** 취소 안 된 투입. 투입을 먼저 취소하면 풀린다. */
  consumptions: { material_consumption_id: bigint; consumption_no: string; input_qty: Prisma.Decimal }[];
}

export const NO_MATERIAL_USE: IssueMaterialUse = { consumptions: [] };

export const MATERIAL_USE_MESSAGES = {
  FINALIZED: '자재 사용이 확정된 W/O의 출고는 취소할 수 없습니다.',
  PRODUCED: '투입을 스캔하지 않는 공정은 실적이 있으면 출고를 취소할 수 없습니다. 남은 자재는 반납으로 돌리세요.',
  MOVED: '반납·폐기·이관한 자재가 있어 출고를 취소할 수 없습니다. 남은 자재는 반납으로 돌리세요.',
  CONFIRMED: '투입 확인이나 채움이 있어 출고를 취소할 수 없습니다. 그 기록을 먼저 취소하세요.',
  CONSUMED: '이미 투입한 자재가 있어 출고를 취소할 수 없습니다. 투입을 먼저 취소하세요.',
} as const;

/** 후속 목록에 실리는 것은 투입뿐이다 — 나머지를 SUCCESSOR_EXISTS 로 내면 화면이 빈 후속 목록을 안내한다. */
export const MATERIAL_USE_CODE = {
  FINALIZED: ERROR_CODE.STATE_LOCKED, PRODUCED: ERROR_CODE.STATE_LOCKED, MOVED: ERROR_CODE.STATE_LOCKED, CONFIRMED: ERROR_CODE.STATE_LOCKED,
  CONSUMED: ERROR_CODE.SUCCESSOR_EXISTS,
} as const;

/** 정정·취소로 바뀌지 않은 실적 가운데 취소 행이 아닌 것 — `ACTIVE_RESULT_WHERE` ∧ ¬`CANCELLED_RESULT_WHERE`(`work-order-progress.ts`)와 같은 뜻이다. */
const LIVE_RESULT = Prisma.sql`NOT EXISTS (SELECT 1 FROM production.production_result c WHERE c.corrects_production_result_id = pr.production_result_id)
              AND (pr.corrects_production_result_id IS NULL OR pr.good_qty + pr.defect_qty + pr.hold_qty + pr.scrap_qty + pr.rework_qty <> 0)`;

/**
 * 출고 → 지시서 → W/O 로 찾는다. LOT 만으로 세지 않는다 — 반납됐다가 다른 W/O 로 다시 나간 LOT 은 앞 W/O 의 기록이 이 출고를
 * 막으면 안 된다. 같은 W/O 로 다시 나갔으면 이 출고를 전기한 «뒤»에 저장된 기록만 이 출고의 것이다(발생 시각은 단말이 보내 소급될 수 있다).
 * - 투입 스캔이 만든 자동 출고는 그 투입이 출고보다 «먼저» 저장된다 — 시각과 상관없이 그 투입을 이 출고의 것으로 센다.
 * - 투입을 스캔하지 않는 공정은 투입 기록이 없다 — 어느 LOT 을 썼는지 몰라 살아 있는 실적이 하나라도 있으면 막는다(취소한 실적은 뺀다).
 * - 채움은 그 품목이 모자랐다는 뜻이라 다른 LOT 으로 채웠어도 출고분은 다 쓴 것이다 — 품목으로 본다.
 * - 조정은 투입 확인·채움 말고는 전부 「옮겼다」로 본다 — 새 종류가 생기면 막는 쪽이다.
 * - 이관받은 W/O 는 따라가지 않는다 — 살아 있는 이관 자체가 막는다.
 */
export async function issueMaterialUses(db: Db, issueIds: readonly bigint[]): Promise<Map<bigint, IssueMaterialUse>> {
  if (issueIds.length === 0) return new Map();
  const held = await db.$queryRaw<{ goods_issue_id: bigint; work_order_id: bigint; lot_ids: bigint[]; posted_at: Date; auto_consumption_id: bigint | null; locked: LockedUse | null }[]>`
    SELECT gi.goods_issue_id, r.work_order_id, l.lot_ids, t.posted_at, gi.auto_consumption_id,
           CASE
             WHEN EXISTS (SELECT 1 FROM production.work_order_final_close f WHERE f.work_order_id = r.work_order_id) THEN 'FINALIZED'
             WHEN NOT ro.material_input_managed
              AND EXISTS (SELECT 1 FROM production.production_result pr WHERE pr.work_order_id = r.work_order_id AND ${LIVE_RESULT}) THEN 'PRODUCED'
             WHEN EXISTS (SELECT 1 FROM production.material_return_line m
                            JOIN logistics.goods_issue_line gil ON gil.goods_issue_line_id = m.goods_issue_line_id
                           WHERE gil.goods_issue_id = gi.goods_issue_id)
               OR EXISTS (SELECT 1 FROM production.work_order_close_adjustment a
                           WHERE a.work_order_id = r.work_order_id AND a.lot_id = ANY(l.lot_ids) AND a.cancelled_at IS NULL
                             AND a.created_at > t.posted_at AND a.kind_code NOT IN ('INPUT_CONFIRM', 'FILL'))
               OR EXISTS (SELECT 1 FROM production.material_purge p
                           WHERE p.work_order_id = r.work_order_id AND p.lot_id = ANY(l.lot_ids) AND p.cancelled_at IS NULL
                             AND p.recorded_at > t.posted_at) THEN 'MOVED'
             WHEN EXISTS (SELECT 1 FROM production.work_order_close_adjustment a
                           WHERE a.work_order_id = r.work_order_id AND a.cancelled_at IS NULL AND a.created_at > t.posted_at
                             AND ((a.kind_code = 'INPUT_CONFIRM' AND a.lot_id = ANY(l.lot_ids))
                               OR (a.kind_code = 'FILL' AND a.item_id = ANY(l.item_ids)))) THEN 'CONFIRMED'
           END AS locked
      FROM logistics.goods_issue gi
      JOIN logistics.picking_order po ON gi.source_document_type_code = 'PICKING_ORDER' AND po.picking_order_id = gi.source_document_id
      JOIN logistics.material_issue_request r
        ON po.source_document_type_code = 'MATERIAL_ISSUE_REQUEST' AND r.material_issue_request_id = po.source_document_id
      JOIN production.work_order w ON w.work_order_id = r.work_order_id
      JOIN planning.routing_operation ro ON ro.routing_operation_id = w.routing_operation_id
      CROSS JOIN LATERAL (SELECT COALESCE(array_agg(lot_id), '{}') AS lot_ids, COALESCE(array_agg(item_id), '{}') AS item_ids
                            FROM logistics.goods_issue_line WHERE goods_issue_id = gi.goods_issue_id) l
      CROSS JOIN LATERAL (SELECT COALESCE(min(recorded_at), gi.created_at) AS posted_at FROM inventory.inventory_transaction
                           WHERE source_document_type_code = 'GOODS_ISSUE' AND source_document_id = gi.goods_issue_id
                             AND reversal_of_transaction_id IS NULL) t
     WHERE gi.goods_issue_id = ANY(${issueIds}::bigint[]) AND r.request_type_code = 'WORK_ORDER'`;
  if (held.length === 0) return new Map();
  const consumptions = await db.material_consumption.findMany({
    where: {
      work_order_id: { in: [...new Set(held.map((row) => row.work_order_id))] }, lot_id: { in: [...new Set(held.flatMap((row) => row.lot_ids))] },
      ...COUNTED_CONSUMPTION,
    },
    select: { material_consumption_id: true, consumption_no: true, input_qty: true, work_order_id: true, lot_id: true, recorded_at: true },
    orderBy: { material_consumption_id: 'asc' },
  });
  return new Map(held.map((row) => {
    const lots = new Set(row.lot_ids);
    const own = consumptions.filter((used) => used.work_order_id === row.work_order_id && lots.has(used.lot_id)
      // 읽은 시각은 밀리초까지다 — 같은 밀리초는 출고 뒤로 본다(막는 쪽).
      && (used.recorded_at >= row.posted_at || used.material_consumption_id === row.auto_consumption_id));
    return [row.goods_issue_id, {
      ...(row.locked === null ? {} : { locked: row.locked }),
      consumptions: own.map(({ material_consumption_id, consumption_no, input_qty }) => ({ material_consumption_id, consumption_no, input_qty })),
    }];
  }));
}
