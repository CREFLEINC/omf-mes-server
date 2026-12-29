import { Prisma } from '@prisma/client';

import { PRODUCED_LOT_TYPES } from './lot-type';
import { WORK_ORDER_LOT_SOURCE } from './lot-source';
import { liveAllocatedSumSqlText } from './result-allocation';

/**
 * 이 W/O 가 이어 채울 수 있는 «앞 W/O 의 덜 찬 생산 LOT» — 먼저 만든 순(사용자 결정 2026-12-29). 앞 교대는 채운 만큼 실적을 남기고
 * 마감하고, 다음 교대는 자기 W/O 의 실적으로 같은 LOT 을 마저 채운다. 실적은 W/O 마다 따로 남고 LOT 은 합쳐진다.
 * 같은 라인·품목·공정·W/O 유형·단위여야 하고, 재공 위치도 같아야 한다 — 다르면 한 LOT 의 재공 재고가 두 자리로 갈린다.
 * 보류·불량·OQC 판정을 받았거나 이미 제품 입고한 LOT 은 덜 찼어도 끝난 물건이라 뺀다(OQC 보류는 다시 판정하므로 둔다).
 * ⛔ 실적을 담기 전에는 LOT 을 잠근 «뒤»에 부른다 — 두 W/O 가 같은 LOT 의 남은 자리를 함께 보지 않게.
 */
export async function continuableLotIds(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  workOrderId: bigint,
  among?: readonly bigint[],
): Promise<bigint[]> {
  const rows = await db.$queryRaw<{ lot_id: bigint }[]>`
    SELECT l.lot_id
      FROM production.work_order me
      JOIN planning.routing_operation mo ON mo.routing_operation_id = me.routing_operation_id
      JOIN production.work_order prev ON prev.production_line_id = me.production_line_id AND prev.item_id = me.item_id
       AND prev.uom_id = me.uom_id AND prev.work_order_type_code IS NOT DISTINCT FROM me.work_order_type_code
       AND prev.in_process_location_id IS NOT DISTINCT FROM me.in_process_location_id
       AND prev.work_order_id <> me.work_order_id AND prev.closed_at IS NOT NULL
      JOIN planning.routing_operation po ON po.routing_operation_id = prev.routing_operation_id AND po.process_id = mo.process_id
      JOIN trace.lot l ON l.source_type_code = ${WORK_ORDER_LOT_SOURCE} AND l.source_id = prev.work_order_id
      CROSS JOIN LATERAL (SELECT ${Prisma.raw(liveAllocatedSumSqlText('l.lot_id'))} AS qty) filled
     WHERE me.work_order_id = ${workOrderId} AND me.closed_at IS NULL AND me.status_code <> 'CANCELLED'
       ${among === undefined ? Prisma.empty : Prisma.sql`AND l.lot_id = ANY(${[...among]}::bigint[])`}
       AND l.lot_type_code = ANY(${PRODUCED_LOT_TYPES}::text[]) AND l.lifecycle_status_code = 'ACTIVE'
       AND l.completed_at IS NULL AND l.status_code <> 'DEFECTIVE'
       AND filled.qty > 0 AND filled.qty < l.initial_qty
       AND NOT EXISTS (SELECT 1 FROM trace.lot_hold h WHERE h.lot_id = l.lot_id AND h.released_at IS NULL)
       AND NOT EXISTS (SELECT 1 FROM logistics.goods_receipt_line gl JOIN logistics.goods_receipt g ON g.goods_receipt_id = gl.goods_receipt_id
                        WHERE gl.lot_id = l.lot_id AND g.status_code <> 'CANCELLED')
       AND COALESCE((SELECT r.overall_judgment_code FROM quality.inspection_request q
                       JOIN quality.inspection_result r ON r.inspection_request_id = q.inspection_request_id AND r.status_code = 'CONFIRMED'
                      WHERE q.lot_id = l.lot_id AND q.inspection_type_code = 'OQC' AND q.target_type_code = 'LOT' AND q.status_code <> 'CANCELLED'
                      ORDER BY r.inspection_round DESC LIMIT 1), 'HELD') = 'HELD'
     ORDER BY l.lot_id`;
  return rows.map((row) => row.lot_id);
}

/** 이 W/O 에 지금 채울 LOT 이 있는가 — 자기 미완료 LOT 이나 이어 채울 앞 W/O 의 LOT. `GET /trace/lots?currentOnly=true` 가 LOT 을 내는 조건과 같다. */
export async function hasCurrentLot(tx: Prisma.TransactionClient, workOrderId: bigint): Promise<boolean> {
  const own = await tx.lot.findFirst({
    where: {
      source_type_code: WORK_ORDER_LOT_SOURCE, source_id: workOrderId, lot_type_code: { in: [...PRODUCED_LOT_TYPES] },
      completed_at: null, lifecycle_status_code: { in: ['ACTIVE', 'WAITING'] },
    },
    select: { lot_id: true },
  });
  return own !== null || (await continuableLotIds(tx, workOrderId)).length > 0;
}
