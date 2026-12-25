import { Prisma } from '@prisma/client';

export interface RefillLink {
  source_lot_id: bigint;
  target_lot_id: bigint;
  qty: Prisma.Decimal;
}

/**
 * 생산 창고 OQC 가 불량을 뺀 자리를 다른 LOT 의 제품으로 채운 이음(사용자 결정 2026-12-25) — 준 LOT → 받은 LOT, 판정이 여럿이면 합한다. 취소한 판정의 것은 없다.
 * `trace.lot_relation` 에 없는 이음이라 따로 읽는다: 두 LOT 이 서로 채워 주면 고리가 되는데 그 표는 고리를 막는다.
 */
export function refillLinks(db: Pick<Prisma.TransactionClient, '$queryRaw'>, by: 'SOURCE' | 'TARGET', lots: readonly bigint[]): Promise<RefillLink[]> {
  const mine = by === 'SOURCE' ? Prisma.sql`f.source_lot_id` : Prisma.sql`m.lot_id`;
  return db.$queryRaw<RefillLink[]>`
    SELECT f.source_lot_id, m.lot_id AS target_lot_id, SUM(f.refill_qty) AS qty
      FROM quality.lot_oqc_refill f
      JOIN quality.lot_oqc_removal m ON m.lot_oqc_removal_id = f.lot_oqc_removal_id
      JOIN quality.inspection_result r ON r.inspection_result_id = m.inspection_result_id AND r.status_code <> 'CANCELLED'
     WHERE ${mine} = ANY(${[...lots]}::bigint[])
     GROUP BY f.source_lot_id, m.lot_id ORDER BY MIN(m.created_at), f.source_lot_id, m.lot_id`;
}
