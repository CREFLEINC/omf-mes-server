import { Prisma } from '@prisma/client';

import type { RefillLink } from './refill-links';

/**
 * 생산 창고 OQC 가 뺀 불량의 이음(사용자 결정 2026-12-26) — 뺀 LOT → 불량 LOT, 판정이 여럿이면 합한다. 취소한 판정의 것은 없다.
 * 한 불량 LOT 에 여러 LOT 의 불량이 모이는데 `trace.lot_relation` 과 `parent_lot_id` 에는 처음 뺀 LOT 하나만 있어 뺀 기록에서 읽는다.
 */
export function defectPoolLinks(db: Pick<Prisma.TransactionClient, '$queryRaw'>, by: 'SOURCE' | 'TARGET', lots: readonly bigint[]): Promise<RefillLink[]> {
  const mine = by === 'SOURCE' ? Prisma.sql`m.lot_id` : Prisma.sql`m.defect_lot_id`;
  return db.$queryRaw<RefillLink[]>`
    SELECT m.lot_id AS source_lot_id, m.defect_lot_id AS target_lot_id, SUM(m.removed_qty) AS qty
      FROM quality.lot_oqc_removal m
      JOIN quality.inspection_result r ON r.inspection_result_id = m.inspection_result_id AND r.status_code <> 'CANCELLED'
     WHERE ${mine} = ANY(${[...lots]}::bigint[])
     GROUP BY m.lot_id, m.defect_lot_id ORDER BY MIN(m.lot_oqc_removal_id)`;
}
