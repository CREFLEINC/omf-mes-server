import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, field } from '../../common/errors';
import { TERMINAL_LABEL_DOCUMENT_TYPES } from '../terminal-access/terminal-app-read-scope';
import { documentIssueTimeBoundary } from './document-issue-time-boundary';
import type { DocumentIssueListQuery } from './document-issue-query.service';

const MAX_MS = 92 * 86_400_000;

const invalid = (name: string, code: string, message: string) => new ContractException(HttpStatus.BAD_REQUEST, [field(name, code, message)]);

/** 「라벨 발행 이력」(P-06-04)은 기간이 있어야 한다 — 기간 없이 읽으면 공장의 발행 기록 전부를 훑는다. */
function periodOf(query: DocumentIssueListQuery): { from: Date; to: Date } {
  for (const name of ['issuedFrom', 'issuedTo'] as const) {
    if (query[name] === undefined) throw invalid(name, ERROR_CODE.REQUIRED, '라벨 발행 이력은 발행 기간이 필요합니다 — issuedFrom 과 issuedTo 를 함께 주세요.');
  }
  const from = new Date(documentIssueTimeBoundary(query.issuedFrom as string));
  const to = new Date(documentIssueTimeBoundary(query.issuedTo as string));
  if (!(to.getTime() > from.getTime()) || to.getTime() - from.getTime() > MAX_MS) {
    throw invalid('issuedTo', ERROR_CODE.RANGE, '발행 기간은 시작보다 뒤여야 하고 92일을 넘을 수 없습니다.');
  }
  return { from, to };
}

/**
 * POP 「라벨 발행 이력」(P-06-04 · 사용자 결정 2026-12-09)의 한 쪽 — 단말 공장의 라벨 3종을 발행 시각 최신순으로 고른다.
 * ⚠ 위치 라벨은 대상이 다형 칸(`target_id`)이라 관계가 없다 — 위치·창고를 직접 묶어 공장을 가린다(LOT 라벨은 `lot_id`).
 */
export async function historyIssueIds(
  tx: Prisma.TransactionClient, query: DocumentIssueListQuery, plantId: bigint, page: { skip: number; take: number },
): Promise<{ ids: bigint[]; total: number }> {
  const { from, to } = periodOf(query);
  const types = TERMINAL_LABEL_DOCUMENT_TYPES.filter((type) => query.documentTypeCode === undefined || type === query.documentTypeCode);
  const pattern = query.q === undefined ? undefined : `%${query.q.replace(/[\\%_]/g, '\\$&')}%`;
  const scoped = Prisma.sql`
      FROM app.document_issue_log d
      LEFT JOIN trace.lot l ON l.lot_id = d.lot_id
      LEFT JOIN mdm.location loc ON d.target_type_code = 'LOCATION' AND loc.location_id = d.target_id
      LEFT JOIN mdm.warehouse w ON w.warehouse_id = loc.warehouse_id
     WHERE d.issued_at >= ${from} AND d.issued_at < ${to}
       AND d.document_type_code IN (${Prisma.join(types.length === 0 ? [''] : types)})
       AND ((d.document_type_code = 'LOCATION_LABEL' AND w.plant_id = ${plantId}) OR (d.document_type_code <> 'LOCATION_LABEL' AND l.plant_id = ${plantId}))
       ${query.lotId === undefined ? Prisma.empty : Prisma.sql`AND d.lot_id = ${BigInt(query.lotId)}`}
       ${query.printOutcome === undefined ? Prisma.empty : Prisma.sql`AND d.print_outcome_code = ${query.printOutcome}`}
       ${pattern === undefined ? Prisma.empty : Prisma.sql`AND (l.lot_no ILIKE ${pattern} OR loc.location_code ILIKE ${pattern})`}`;
  const [rows, counted] = await Promise.all([
    tx.$queryRaw<{ document_issue_log_id: bigint }[]>`
      SELECT d.document_issue_log_id ${scoped}
       ORDER BY d.issued_at DESC, d.document_issue_log_id DESC
       LIMIT ${page.take} OFFSET ${page.skip}`,
    tx.$queryRaw<{ total: bigint }[]>`SELECT count(*) AS total ${scoped}`,
  ]);
  return { ids: rows.map((row) => row.document_issue_log_id), total: Number(counted[0].total) };
}
