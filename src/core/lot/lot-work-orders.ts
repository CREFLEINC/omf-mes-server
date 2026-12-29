import type { Prisma } from '@prisma/client';

import { WORK_ORDER_LOT_SOURCE } from './lot-source';
import { liveAllocationSqlText } from './result-allocation';

// 한 생산 LOT 을 두 W/O 가 채울 수 있다(사용자 결정 2026-12-29 · `continuable-lot.ts`) — 추적은 만든 W/O(`lot.source_id`)가 아니라 실적 배분과 계보 줄을 본다.

/** 최종 마감이 만든 투입 계보 줄의 사건 — `source_event_id` 가 마감한 W/O 다. */
export const WORK_ORDER_FINAL_CLOSE_EVENT = 'WORK_ORDER_FINAL_CLOSE';

/** 투입 계보 줄(`trace.lot_relation` 별칭)의 자재를 쓴 W/O — 최종 마감 전 규칙이 만든 옛 줄은 LOT 을 만든 W/O 다. `target` 은 생산 LOT 별칭이다. */
export function relationWorkOrderSqlText(relation: string, target: string): string {
  return `CASE WHEN ${relation}.source_event_type_code = '${WORK_ORDER_FINAL_CLOSE_EVENT}' THEN ${relation}.source_event_id ELSE ${target}.source_id END`;
}

/** `relationWorkOrderSqlText` 의 메모리 판. */
export function relationWorkOrderOf(relation: { source_event_type_code: string; source_event_id: bigint }, targetSourceId: bigint): bigint {
  return relation.source_event_type_code === WORK_ORDER_FINAL_CLOSE_EVENT ? relation.source_event_id : targetSourceId;
}

/**
 * 원천이 W/O 인 LOT `lotRef`(SQL 식 — 상수만) 하나를 채운 W/O — (work_order_id, qty). `qty` 는 그 W/O 가 담은 양품이다.
 * LOT 을 만든 W/O 는 담은 것이 없어도 낸다(실적이 없으면 `qty` NULL).
 * LOT 여럿은 `LATERAL` 로 붙인다 — 한 번에 모아 조인하면 통계가 낡았을 때 LOT 마다 전부를 다시 계산하는 계획이 될 수 있다.
 */
export function lotWorkOrdersSqlText(lotRef: string): string {
  return `
    SELECT w.work_order_id, w.qty
      FROM trace.lot wl CROSS JOIN LATERAL (
        SELECT f.work_order_id, SUM(f.qty) AS qty
          FROM (SELECT wl.source_id AS work_order_id, NULL::numeric AS qty
                UNION ALL
                SELECT fr.work_order_id, fa.allocated_qty FROM production.production_result_lot_allocation fa
                  JOIN production.production_result fr ON fr.production_result_id = fa.production_result_id
                 WHERE fa.lot_id = wl.lot_id AND ${liveAllocationSqlText('fa')}) f
         GROUP BY f.work_order_id HAVING f.work_order_id = wl.source_id OR SUM(f.qty) > 0) w
     WHERE wl.lot_id = ${lotRef} AND wl.source_type_code = '${WORK_ORDER_LOT_SOURCE}'`;
}

export async function lotWorkOrderIds(db: Pick<Prisma.TransactionClient, '$queryRawUnsafe'>, lotId: bigint): Promise<bigint[]> {
  const rows = await db.$queryRawUnsafe<{ work_order_id: bigint }[]>(`${lotWorkOrdersSqlText('$1::bigint')} ORDER BY w.work_order_id`, lotId);
  return rows.map((row) => row.work_order_id);
}
