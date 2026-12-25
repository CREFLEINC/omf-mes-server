import { Prisma } from '@prisma/client';

import { OQC_REMOVAL_SPLIT_SOURCE } from '../../core/lot/lot-source';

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
 * LOT 하나(`lotRef` — SQL 식)의 마지막 생산 창고 OQC 판정 한 줄. 자기 판정이 없으면 나뉘기 «전»에 받은 가장 가까운 원래 LOT 의
 * 판정을 이어받는다. 조회와 출하 「완료 대기」 거르기가 함께 쓴다.
 * ⛔ 나뉜 «뒤»에 원래 LOT 이 받은 판정은 이어받지 않는다 — 떼어 낸 물건은 그때 검사하지 않았다. 검사 시각은 단말 시계라
 *    서버가 적은 생성 시각끼리 견준다.
 * ⛔ 합격 판정에서 뺀 불량 LOT 은 아무 판정도 이어받지 않는다 — 불량이라 골라낸 물건이다.
 */
export const lastLotOqcSql = (lotRef: string): string => `(
    WITH RECURSIVE up AS (
      SELECT l0.lot_id, l0.lot_no, l0.parent_lot_id, l0.source_type_code, l0.created_at, 'infinity'::timestamptz AS split_at, 0 AS depth
        FROM trace.lot l0 WHERE l0.lot_id = ${lotRef}
      UNION ALL
      SELECT p.lot_id, p.lot_no, p.parent_lot_id, p.source_type_code, p.created_at, up.created_at, up.depth + 1
        FROM up JOIN trace.lot p ON p.lot_id = up.parent_lot_id
       WHERE up.depth < 64 AND up.source_type_code <> '${OQC_REMOVAL_SPLIT_SOURCE}'
    )
    SELECT lr.overall_judgment_code AS judgment_code, lr.inspection_result_id, lr.inspection_result_no AS result_no,
           lr.inspection_round AS round, lr.inspected_at, up.lot_no
      FROM up
      JOIN quality.inspection_request lq ON lq.lot_id = up.lot_id AND lq.inspection_type_code = 'OQC'
       AND lq.target_type_code = 'LOT' AND lq.status_code <> 'CANCELLED'
      JOIN quality.inspection_result lr ON lr.inspection_request_id = lq.inspection_request_id
       AND lr.status_code = 'CONFIRMED' AND lr.overall_judgment_code IS NOT NULL AND lr.created_at < up.split_at
     ORDER BY up.depth, lr.inspection_round DESC
     LIMIT 1)`;

/** LOT 마다 마지막 생산 창고 OQC 판정(`lastLotOqcSql`). 판정이 없는 LOT 은 맵에 없다. */
export async function lotOqcJudgments(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  lotIds: readonly bigint[],
): Promise<Map<bigint, LotOqcJudgment>> {
  const ids = [...new Set(lotIds)];
  if (ids.length === 0) return new Map();
  const rows = await db.$queryRaw<Row[]>`
    SELECT base.lot_id AS base_lot_id, j.*
      FROM unnest(${ids}::bigint[]) AS base(lot_id)
      CROSS JOIN LATERAL ${Prisma.raw(lastLotOqcSql('base.lot_id'))} j`;
  return new Map(rows.map((row) => [row.base_lot_id, {
    judgmentCode: row.judgment_code, inspectionResultId: row.inspection_result_id, resultNo: row.result_no,
    round: row.round, inspectedAt: row.inspected_at, lotNo: row.lot_no,
  }]));
}
