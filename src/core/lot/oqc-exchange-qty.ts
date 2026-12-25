import { Prisma } from '@prisma/client';

const LIVE_RESULT = Prisma.sql`EXISTS (SELECT 1 FROM quality.inspection_result r
                               WHERE r.inspection_result_id = m.inspection_result_id AND r.status_code <> 'CANCELLED')`;

/**
 * 생산 창고 OQC 가 LOT 수량을 바꾼 만큼 — 채워 받은 수량 − 뺀 불량 − 다른 LOT 에 준 수량(사용자 결정 2026-12-25). 취소한 판정의 것은 세지 않는다.
 * `alias` 는 `trace.lot` 의 별칭(코드 상수만).
 */
export function oqcExchangedQtySql(alias: string): Prisma.Sql {
  const lot = Prisma.raw(`${alias}.lot_id`);
  return Prisma.sql`(
    COALESCE((SELECT SUM(f.refill_qty) FROM quality.lot_oqc_refill f JOIN quality.lot_oqc_removal m USING (lot_oqc_removal_id)
               WHERE m.lot_id = ${lot} AND ${LIVE_RESULT}), 0)
    - COALESCE((SELECT SUM(m.removed_qty) FROM quality.lot_oqc_removal m WHERE m.lot_id = ${lot} AND ${LIVE_RESULT}), 0)
    - COALESCE((SELECT SUM(f.refill_qty) FROM quality.lot_oqc_refill f JOIN quality.lot_oqc_removal m USING (lot_oqc_removal_id)
                 WHERE f.source_lot_id = ${lot} AND ${LIVE_RESULT}), 0))`;
}
