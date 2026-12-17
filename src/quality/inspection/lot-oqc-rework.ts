import { Prisma } from '@prisma/client';

export type LotReworkState = 'NOT_DONE' | 'DONE';

/**
 * 마지막 판정 뒤에 재작업으로 처분된 LOT 의 재작업 진행(사용자 결정 2026-12-17). 그런 처분이 없으면 null.
 * 처분이 다 정해지고 그 부적합의 재작업 W/O 실적 합(정정 반영)이 재작업 판정 수량을 채우면 끝난 것이다 — 일부만 손본 LOT 을
 * 검사하면 손보지 않은 제품까지 합격한다. 취소한 W/O 의 실적도 센다 — 재발행은 손보지 않은 수량만 받는다. 출하검사 불합격으로 교체된 LOT 도 근거가 OQC 의뢰라 같이 본다.
 */
export async function lotReworkState(db: Pick<Prisma.TransactionClient, '$queryRaw'>, lotId: bigint): Promise<LotReworkState | null> {
  const [row] = await db.$queryRaw<{ done: boolean }[]>`
    SELECT nc.closed_at IS NOT NULL AND made.qty >= decided.qty AS done
      FROM quality.nonconformance_lot nl
      JOIN quality.nonconformance nc ON nc.nonconformance_id = nl.nonconformance_id
      JOIN quality.inspection_request q ON q.inspection_request_id = nc.inspection_request_id AND q.inspection_type_code = 'OQC'
      CROSS JOIN LATERAL (
        SELECT SUM(d.decision_qty) AS qty, MAX(d.created_at) AS at
          FROM quality.disposition_decision d
         WHERE d.nonconformance_id = nc.nonconformance_id AND d.disposition_type_code = 'REWORK') decided
      CROSS JOIN LATERAL (
        SELECT COALESCE(SUM(r.good_qty + r.defect_qty + r.hold_qty + r.scrap_qty + r.rework_qty), 0) AS qty
          FROM production.work_order w
          JOIN production.production_result r ON r.work_order_id = w.work_order_id
         WHERE w.rework_source_nonconformance_id = nc.nonconformance_id
           AND NOT EXISTS (SELECT 1 FROM production.production_result c WHERE c.corrects_production_result_id = r.production_result_id)) made
     WHERE nl.lot_id = ${lotId} AND decided.qty IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM quality.inspection_request lq
           JOIN quality.inspection_result lr ON lr.inspection_request_id = lq.inspection_request_id
          WHERE lq.lot_id = nl.lot_id AND lq.inspection_type_code = 'OQC' AND lq.target_type_code = 'LOT'
            AND lr.status_code = 'CONFIRMED' AND lr.created_at > decided.at)
     ORDER BY nc.nonconformance_id DESC
     LIMIT 1`;
  return row === undefined ? null : row.done ? 'DONE' : 'NOT_DONE';
}
