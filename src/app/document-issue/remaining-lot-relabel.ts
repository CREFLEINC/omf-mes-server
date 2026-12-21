import { Prisma } from '@prisma/client';

import { MATERIAL_SPLIT_SOURCES, SPLIT_RELATION, mergedSinceLabelSql } from '../../core/lot';

/**
 * 마지막 자재 LOT 라벨이 마지막 부분 출고 분할·피킹 소포장 분할보다 앞선 LOT — 창고에 남은 원래 LOT 을 남은 수량으로 다시 찍는 자리다
 * (omf-all-around#407). 라벨 전에 떼어 낸 소포장을 라벨 뒤에 되돌린 LOT 도 같다(`mergedSinceLabelSql` · 사용자 결정 2026-12-21).
 * 이 LOT 들만으로 된 재발행에 사유가 없으면 서버가 `LOT_SPLIT` 을 붙인다(피처 013 R-7 과 같다).
 * 인쇄 실패 뒤 다시 찍으면 마지막 발행이 분할 뒤라 여기 들지 않는다 — 그때는 지금처럼 사람이 사유를 고른다.
 */
export async function lotsSplitSinceLastLabel(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  lotIds: readonly bigint[],
): Promise<Set<bigint>> {
  const ids = [...new Set(lotIds)];
  if (ids.length === 0) return new Set();
  const rows = await db.$queryRaw<{ lot_id: bigint }[]>`
    SELECT l.lot_id FROM trace.lot l
     CROSS JOIN LATERAL (
       SELECT MAX(d.issued_at) AS at FROM app.document_issue_log d
        WHERE d.target_type_code = 'LOT' AND d.target_id = l.lot_id AND d.document_type_code = 'MATERIAL_LOT_LABEL'
     ) last_label
     WHERE l.lot_id = ANY(${ids}::bigint[])
       AND (last_label.at < (SELECT MAX(COALESCE(r.occurred_at, c.created_at)) FROM trace.lot c
                         LEFT JOIN trace.lot_relation r ON r.target_lot_id = c.lot_id AND r.relation_type_code = ${SPLIT_RELATION}
                        WHERE c.parent_lot_id = l.lot_id AND c.source_type_code IN (${Prisma.join(MATERIAL_SPLIT_SOURCES)})
                          AND c.lifecycle_status_code IS DISTINCT FROM 'VOIDED')
            OR ${mergedSinceLabelSql('l', Prisma.sql`last_label.at`)})`;
  return new Set(rows.map((row) => row.lot_id));
}
