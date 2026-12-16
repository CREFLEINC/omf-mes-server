import { Prisma } from '@prisma/client';

/** 생산 창고 OQC(사용자 결정 2026-12-16) 판정 하나 — 의뢰 = OQC · 대상 `LOT` · `lot_id`. 확정된 결과만 판정이다. */
export interface LotOqcJudgment {
  judgmentCode: string;
  inspectionResultId: bigint;
  resultNo: string;
  round: number;
  inspectedAt: Date;
  /** 판정한 LOT — 나눈 LOT 이 이어받았으면 원래 LOT 이다. */
  lotNo: string;
}

interface Row {
  base_lot_id: bigint;
  judgment_code: string;
  inspection_result_id: bigint;
  result_no: string;
  round: number;
  inspected_at: Date;
  lot_no: string;
}

/**
 * LOT 마다 마지막 생산 창고 OQC 판정. 자기 판정이 없으면 나뉘기 «전»에 받은 가장 가까운 원래 LOT 의 판정을 이어받는다.
 * ⛔ 나뉜 «뒤»에 원래 LOT 이 받은 판정은 이어받지 않는다 — 떼어 낸 물건은 그때 검사하지 않았다. 검사 시각은 단말 시계라
 *    서버가 적은 생성 시각끼리 견준다.
 */
export async function lotOqcJudgments(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  lotIds: readonly bigint[],
): Promise<Map<bigint, LotOqcJudgment>> {
  const ids = [...new Set(lotIds)];
  if (ids.length === 0) return new Map();
  const rows = await db.$queryRaw<Row[]>`
    WITH RECURSIVE up AS (
      SELECT l.lot_id AS base_lot_id, l.lot_id, l.lot_no, l.parent_lot_id, l.created_at, 'infinity'::timestamptz AS split_at, 0 AS depth
        FROM trace.lot l WHERE l.lot_id = ANY(${ids}::bigint[])
      UNION ALL
      SELECT up.base_lot_id, p.lot_id, p.lot_no, p.parent_lot_id, p.created_at, up.created_at, up.depth + 1
        FROM up JOIN trace.lot p ON p.lot_id = up.parent_lot_id
       WHERE up.depth < 64
    )
    SELECT DISTINCT ON (up.base_lot_id) up.base_lot_id, r.overall_judgment_code AS judgment_code, r.inspection_result_id,
           r.inspection_result_no AS result_no, r.inspection_round AS round, r.inspected_at, up.lot_no
      FROM up
      JOIN quality.inspection_request q ON q.lot_id = up.lot_id AND q.inspection_type_code = 'OQC'
       AND q.target_type_code = 'LOT' AND q.status_code <> 'CANCELLED'
      JOIN quality.inspection_result r ON r.inspection_request_id = q.inspection_request_id
       AND r.status_code = 'CONFIRMED' AND r.overall_judgment_code IS NOT NULL AND r.created_at < up.split_at
     ORDER BY up.base_lot_id, up.depth, r.inspection_round DESC`;
  return new Map(rows.map((row) => [row.base_lot_id, {
    judgmentCode: row.judgment_code, inspectionResultId: row.inspection_result_id, resultNo: row.result_no,
    round: row.round, inspectedAt: row.inspected_at, lotNo: row.lot_no,
  }]));
}
