import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, field } from '../../common/errors';
import {
  PagedResponse,
  pageRequest,
  pagedResponse,
} from '../../common/pagination';
import type { TerminalContext } from '../../auth/terminal-context';
import { PrismaService } from '../../prisma/prisma.service';
import { historyIssueIds } from './document-issue-history';
import { loadIssueReprints } from './document-issue-reprint';
import { documentIssueTimeBoundary } from './document-issue-time-boundary';
import {
  DocumentTargetType,
  loadDocumentIssueTargets,
} from './document-issue-target-lookup';
import {
  DOCUMENT_ISSUE_INCLUDE,
  DocumentIssueRow,
  DocumentIssueView,
  ReasonLookup,
  documentIssueView,
} from './document-issue-view';

export interface DocumentIssueListQuery {
  documentTypeCode?: string;
  targetTypeCode?: DocumentTargetType;
  targetId?: number;
  lotId?: number;
  issuedFrom?: string;
  issuedTo?: string;
  printOutcome?: string;
  q?: string;
  page?: number;
  size?: number;
}

const ISSUE_ORDER_BY: Prisma.document_issue_logOrderByWithRelationInput[] = [{ issued_at: 'desc' }, { document_issue_log_id: 'desc' }];

@Injectable()
export class DocumentIssueQueryService {
  constructor(private readonly prisma: PrismaService) {}

  /** 단말이 대상 없이 부르면 「라벨 발행 이력」(P-06-04)의 기간 조회다 — 그 단말 공장의 라벨만 낸다. */
  async list(
    query: DocumentIssueListQuery,
    terminal: TerminalContext | null = null,
  ): Promise<PagedResponse<DocumentIssueView>> {
    assertQuery(query);
    const history = terminal !== null && query.targetTypeCode === undefined;
    if (query.q !== undefined && !history) {
      throw new ContractException(HttpStatus.BAD_REQUEST, [field('q', ERROR_CODE.INVALID, '검색어는 단말의 라벨 발행 이력 조회에서만 씁니다.')]);
    }
    const page = pageRequest(query);
    return this.prisma.$transaction(
      async (tx) => {
        const picked = history ? await historyIssueIds(tx, query, terminal.plantId, page) : null;
        const where = picked === null ? documentIssueWhere(query) : { document_issue_log_id: { in: picked.ids } };
        const [rows, total] = await Promise.all([
          tx.document_issue_log.findMany({
            where,
            include: DOCUMENT_ISSUE_INCLUDE,
            orderBy: ISSUE_ORDER_BY,
            ...(picked === null ? { skip: page.skip, take: page.take } : {}),
          }),
          picked === null ? tx.document_issue_log.count({ where }) : picked.total,
        ]);
        if (!Number.isSafeInteger(total))
          throw new Error('Document issue count exceeds safe range');
        const [targets, reasons, reprints] = await Promise.all([
          loadDocumentIssueTargets(tx, rows),
          loadDocumentIssueReasons(tx, rows),
          picked === null ? undefined : loadIssueReprints(tx, rows),
        ]);
        return pagedResponse(
          rows.map((row) => documentIssueView(row, targets, reasons, reprints?.get(row.document_issue_log_id))),
          total,
          page,
        );
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  async get(documentIssueLogId: number): Promise<DocumentIssueView> {
    if (!Number.isSafeInteger(documentIssueLogId))
      throw rangeError(
        'documentIssueLogId',
        '발행 기록 식별자 범위가 너무 큽니다.',
      );
    return this.prisma.$transaction(
      async (tx) => {
        const row = await tx.document_issue_log.findUnique({
          where: { document_issue_log_id: BigInt(documentIssueLogId) },
          include: DOCUMENT_ISSUE_INCLUDE,
        });
        if (row === null) throw new NotFoundException('없는 발행 기록입니다.');
        const [targets, reasons] = await Promise.all([
          loadDocumentIssueTargets(tx, [row]),
          loadDocumentIssueReasons(tx, [row]),
        ]);
        return documentIssueView(row, targets, reasons);
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }
}

export function documentIssueWhere(
  query: DocumentIssueListQuery,
): Prisma.document_issue_logWhereInput {
  const issuedAt = {
    ...(query.issuedFrom === undefined
      ? {}
      : { gte: documentIssueTimeBoundary(query.issuedFrom) }),
    ...(query.issuedTo === undefined
      ? {}
      : { lt: documentIssueTimeBoundary(query.issuedTo) }),
  };
  return {
    ...(query.documentTypeCode === undefined
      ? {}
      : { document_type_code: query.documentTypeCode }),
    ...(query.targetTypeCode === undefined
      ? {}
      : { target_type_code: query.targetTypeCode }),
    ...(query.targetId === undefined
      ? {}
      : { target_id: BigInt(query.targetId) }),
    ...(query.lotId === undefined ? {} : { lot_id: BigInt(query.lotId) }),
    ...(query.printOutcome === undefined
      ? {}
      : { print_outcome_code: query.printOutcome }),
    ...(Object.keys(issuedAt).length === 0 ? {} : { issued_at: issuedAt }),
  };
}

function assertQuery(query: DocumentIssueListQuery): void {
  if ((query.targetTypeCode === undefined) !== (query.targetId === undefined)) {
    const missing =
      query.targetTypeCode === undefined ? 'targetTypeCode' : 'targetId';
    throw new ContractException(HttpStatus.BAD_REQUEST, [
      field(
        missing,
        ERROR_CODE.PAIR,
        '대상 유형과 대상 식별자는 함께 지정해야 합니다.',
      ),
    ]);
  }
  for (const name of ['targetId', 'lotId'] as const) {
    if (query[name] !== undefined && !Number.isSafeInteger(query[name]))
      throw rangeError(name, '식별자 범위가 너무 큽니다.');
  }
}

function rangeError(name: string, message: string): ContractException {
  return new ContractException(HttpStatus.BAD_REQUEST, [
    field(name, ERROR_CODE.RANGE, message),
  ]);
}

export async function loadDocumentIssueReasons(
  tx: Prisma.TransactionClient,
  rows: DocumentIssueRow[],
): Promise<ReasonLookup> {
  const codes = [
    ...new Set(rows.flatMap((row) => row.reissue_reason_code ?? [])),
  ];
  if (codes.length === 0) return new Map();
  const values = await tx.code_value.findMany({
    where: {
      code: { in: codes },
      code_group: { group_code: 'REISSUE_REASON' },
    },
    select: { code: true, code_name: true },
  });
  return new Map(values.map((value) => [value.code, value.code_name]));
}
