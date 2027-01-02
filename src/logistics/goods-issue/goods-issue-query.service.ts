import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ERROR_CODE, field, one } from '../../common/errors';
import { filter } from '../../common/master';
import { PagedResponse, pageRequest, pagedResponse } from '../../common/pagination';
import { PRODUCTION_WAREHOUSE } from '../../core/material-issue/production-warehouse';
import { PrismaService } from '../../prisma/prisma.service';
import { issuesRemaining, partiallyReceivedIssueIds } from '../shopfloor-receipt/issue-remaining';
import { TerminalListScope } from '../terminal-list-scope';
import {
  GoodsIssueDetail,
  GoodsIssueLineView,
  GoodsIssueView,
  GOODS_ISSUE_LINE_INCLUDE,
  goodsIssueLineView,
  goodsIssueView,
} from './goods-issue-view';
import { goodsIssueSummaries } from './goods-issue-summary';
import { APPROVAL_TYPE, TARGET_TYPE } from './goods-issue.service';
import { scanPostableWhere } from './issue-scan-post';

export interface GoodsIssueQuery {
  issuedAtFrom?: string;
  issuedAtTo?: string;
  issueTypeCode?: string;
  sourceDocumentTypeCode?: string;
  itemTypeCode?: string[] | string;
  sourceWarehouseId?: unknown;
  statusCode?: string;
  reasonCode?: string;
  supplierId?: unknown;
  goodsIssueLineId?: unknown;
  lotId?: unknown;
  lotIds?: number[];
  withLines?: unknown;
  awaitingShopfloorReceiptOnly?: unknown;
  /** 덜 받아서 나머지를 더 받을 수 있는 출고만(client#2727) — 첫 수령을 기다리는 출고와 겹치지 않는다. */
  partiallyReceivedOnly?: unknown;
  /** PDA 가 LOT 을 스캔해 내보낼 출고만 — 단말이 물으면 단말 창고에서 나갈 것으로 좁힌다(실물이 있는 창고만 내보낸다). */
  awaitingScanPostOnly?: unknown;
  /** 도착 위치(LOCATION)의 창고(점검 29). 단말 창고로 대신 걸지 않는다 — 같은 목록을 자재창고 PDA 는 출발 창고로 쓴다. */
  destinationWarehouseId?: unknown;
  q?: string;
  /** 출고일시 정렬(omf-all-around#395) — `issuedAt,asc` 면 오래된 출고가 위, 그 밖은 최신순. */
  sort?: string;
  page?: unknown;
  size?: unknown;
}

/** `supplierId` 짝 — 물리에 `supplier_id` 칸이 없다(I-4.md §1-2 · §8-3 ⓔ). 도착지를
 *  비운 자체 폐기는 이 필터로 안 잡힌다 — 사실이 그렇다. */
const SUPPLIER_DESTINATION_TYPES = ['PARTNER', 'DISPOSAL_SITE'];

/**
 * 생산창고 입고를 기다리는 출고 — 전기된 원천 피킹 지시 출고(생산 창고로 가는 자재 출고)이고 생산창고 입고가 없다.
 * 같은 LOT 의 폐기·반품 출고가 후보에 걸리지 않게 원천으로 가른다(피처 008 R-7). 수령 중복 판정과 같은 축이다.
 */
const AWAITING_SHOPFLOOR_RECEIPT: Prisma.goods_issueWhereInput = {
  source_document_type_code: 'PICKING_ORDER',
  status_code: 'POSTED',
  shopfloor_receipt: { none: { status_code: { not: 'CANCELLED' } } },
};

const partiallyReceivedWhere = async (db: Prisma.TransactionClient): Promise<Prisma.goods_issueWhereInput> =>
  ({ goods_issue_id: { in: await partiallyReceivedIssueIds(db) } });

/**
 * PDA 생산창고 입고(M-01-09)가 단말 창고로 부르는 목록(`awaitingShopfloorReceiptOnly` 또는 `partiallyReceivedOnly` · `destinationWarehouseId`)과 같은 조건.
 * 창고 없는 단말은 공장의 생산 창고 전체다. 도착 위치 없는 W/O 출고는 받을 창고가 없어 세지 않는다.
 */
export async function shopfloorReceiptWhere(
  db: Prisma.TransactionClient, scope: TerminalListScope, state: 'WAITING' | 'PARTIAL',
): Promise<Prisma.goods_issueWhereInput> {
  const locations = await db.location.findMany({
    where: scope.warehouseId === null
      ? { warehouse: { plant_id: scope.plantId, warehouse_type_code: PRODUCTION_WAREHOUSE } }
      : { warehouse_id: scope.warehouseId },
    select: { location_id: true },
  });
  return {
    ...(state === 'WAITING' ? AWAITING_SHOPFLOOR_RECEIPT : await partiallyReceivedWhere(db)),
    warehouse: { plant_id: scope.plantId },
    destination_type_code: 'LOCATION',
    destination_id: { in: locations.map((location) => location.location_id) },
  };
}

/**
 * 자재 / 제품 재고 관리의 폐기 처리 이력(omf-all-around#375) — 그 품목 유형의 라인이 하나라도 있는 전표 — 와 여러 LOT 거르기.
 * `lotId` 축과 겹치지 않게 AND 로 묶는다.
 */
function lineWhere(codes: string[] | undefined, lotIds: number[] | undefined): Prisma.goods_issueWhereInput {
  const and: Prisma.goods_issueWhereInput[] = [
    ...(codes === undefined ? [] : [{ goods_issue_line: { some: { item: { item_type_code: { in: codes } } } } }]),
    ...(lotIds === undefined ? [] : [{ goods_issue_line: { some: { lot_id: { in: lotIds } } } }]),
  ];
  return and.length === 0 ? {} : { AND: and };
}

const codeList = (raw: string[] | string | undefined): string[] | undefined => {
  if (raw === undefined) return undefined;
  const codes = (Array.isArray(raw) ? raw : raw.split(',')).filter((code) => code !== '');
  return codes.length === 0 ? undefined : codes;
};

/** 조회 3건. 화면은 `W-01-05`·`W-01-06`·`P-01-02` 가 소유한다(등록·전기·상신은 다른 PR). */
@Injectable()
export class GoodsIssueQueryService {
  constructor(private readonly prisma: PrismaService) {}

  async list(query: GoodsIssueQuery, terminal?: { plantId: bigint; warehouseId: bigint | null }): Promise<PagedResponse<GoodsIssueView>> {
    const terminalPlantId = terminal?.plantId;
    // `page`·`size` 는 형제 목록과 같이 «자른다»(`pagination.ts`) — 400 은 식별자 축에만.
    const page = pageRequest({ page: number(query.page), size: number(query.size) });
    const sourceWarehouseId = numeric('sourceWarehouseId', query.sourceWarehouseId);
    const supplierId = numeric('supplierId', query.supplierId);
    const goodsIssueLineId = numeric('goodsIssueLineId', query.goodsIssueLineId);
    const lotId = numeric('lotId', query.lotId);
    const destinationWarehouseId = numeric('destinationWarehouseId', query.destinationWarehouseId);
    const destinationLocationIds = destinationWarehouseId === undefined
      ? undefined
      : (await this.prisma.location.findMany({ where: { warehouse_id: destinationWarehouseId }, select: { location_id: true } }))
          .map((location) => location.location_id);

    const where: Prisma.goods_issueWhereInput = {
      ...filter('source_warehouse_id', sourceWarehouseId),
      ...(terminalPlantId === undefined ? {} : { warehouse: { plant_id: terminalPlantId } }),
      ...(query.issueTypeCode === undefined ? {} : { issue_type_code: query.issueTypeCode }),
      ...(query.sourceDocumentTypeCode === undefined
        ? {}
        : { source_document_type_code: query.sourceDocumentTypeCode }),
      ...(query.statusCode === undefined ? {} : { status_code: query.statusCode }),
      ...(query.reasonCode === undefined ? {} : { reason_code: query.reasonCode }),
      ...supplierWhere(supplierId),
      ...(goodsIssueLineId === undefined
        ? {}
        : { goods_issue_line: { some: { goods_issue_line_id: goodsIssueLineId } } }),
      // 자재 LOT 라벨 스캔(M-01-09 · 피처 008 R-7) — 분할 LOT 이면 그 분할을 일으킨 출고, 전량 출고면 원래 LOT 의 출고.
      ...(lotId === undefined ? {} : { goods_issue_line: { some: { lot_id: lotId } } }),
      ...(isTrue(query.awaitingShopfloorReceiptOnly) ? AWAITING_SHOPFLOOR_RECEIPT : {}),
      ...(isTrue(query.partiallyReceivedOnly) ? await partiallyReceivedWhere(this.prisma) : {}),
      ...(isTrue(query.awaitingScanPostOnly) ? await scanPostableWhere(this.prisma, terminal?.warehouseId ?? undefined, TARGET_TYPE, APPROVAL_TYPE) : {}),
      // destination_id 는 다형 참조라 관계가 없다 — 창고의 위치 id 로 건다.
      ...(destinationLocationIds === undefined
        ? {}
        : { destination_type_code: 'LOCATION', destination_id: { in: destinationLocationIds } }),
      // 「출고번호 검색」(계약) — goodsIssueLineId 축과 갈린다(라인 QR 은 이 축으로 안 풀린다).
      ...(query.q === undefined ? {} : { goods_issue_no: { contains: query.q, mode: 'insensitive' } }),
      ...issuedAtWhere(query.issuedAtFrom, query.issuedAtTo),
      ...lineWhere(codeList(query.itemTypeCode), query.lotIds),
    };

    const [rows, total] = await Promise.all([
      this.prisma.goods_issue.findMany({
        where,
        include: {
          approval_request: { select: { status_code: true } },
          ...(isTrue(query.withLines) ? { goods_issue_line: { orderBy: { line_no: 'asc' }, include: GOODS_ISSUE_LINE_INCLUDE } } : {}),
        },
        // 기본 최신 우선(입고·P/O 선례 · tie-break 는 PK). `issuedAt,asc` 면 오래된 순(omf-all-around#395).
        orderBy:
          query.sort === 'issuedAt,asc'
            ? [{ issued_at: 'asc' }, { goods_issue_id: 'asc' }]
            : [{ issued_at: 'desc' }, { goods_issue_id: 'desc' }],
        skip: page.skip,
        take: page.take,
      }),
      this.prisma.goods_issue.count({ where }),
    ]);
    const summaryOf = await goodsIssueSummaries(this.prisma, rows);
    return pagedResponse(
      rows.map((row) => ({
        ...goodsIssueView(row, summaryOf(row)),
        approvalStatusCode: row.approval_request?.status_code ?? null,
        ...(isTrue(query.withLines) ? { lines: row.goods_issue_line.map(goodsIssueLineView) } : {}),
      })),
      total,
      page,
    );
  }

  /** 없으면 404 다(계약 선언). */
  async get(goodsIssueId: number): Promise<{ detail: GoodsIssueDetail; versionNo: number }> {
    const row = await this.prisma.goods_issue.findUnique({ where: { goods_issue_id: goodsIssueId } });
    if (!row) throw new NotFoundException('없는 출고입니다.');
    return {
      detail: { goodsIssue: goodsIssueView(row, (await goodsIssueSummaries(this.prisma, [row]))(row)), lines: await this.linesOf(goodsIssueId) },
      versionNo: row.version_no,
    };
  }

  /** 계약 미선언이나 404 를 낸다(I-4.md §6-4 — I-2 R-1·I-3 과 같은 판정). */
  async lines(goodsIssueId: number): Promise<GoodsIssueLineView[]> {
    const exists = await this.prisma.goods_issue.findUnique({
      where: { goods_issue_id: goodsIssueId },
      select: { goods_issue_id: true },
    });
    if (!exists) throw new NotFoundException('없는 출고입니다.');
    return this.linesOf(goodsIssueId);
  }

  private async linesOf(goodsIssueId: number): Promise<GoodsIssueLineView[]> {
    return (await goodsIssueLinesWithRemaining(this.prisma, [BigInt(goodsIssueId)])).get(BigInt(goodsIssueId)) ?? [];
  }
}

/** 출고마다 모든 줄과 받은 · 남은 양. */
export async function goodsIssueLinesWithRemaining(db: Prisma.TransactionClient, goodsIssueIds: readonly bigint[]): Promise<Map<bigint, GoodsIssueLineView[]>> {
  const [rows, remaining] = await Promise.all([
    db.goods_issue_line.findMany({ where: { goods_issue_id: { in: [...goodsIssueIds] } }, orderBy: { line_no: 'asc' }, include: GOODS_ISSUE_LINE_INCLUDE }),
    issuesRemaining(db, goodsIssueIds),
  ]);
  const remainingOf = new Map([...remaining.values()].flatMap((issue) => issue.lines).map((line) => [line.goodsIssueLineId, line]));
  const linesOf = new Map<bigint, GoodsIssueLineView[]>(goodsIssueIds.map((id) => [id, []]));
  for (const row of rows) {
    const line = remainingOf.get(row.goods_issue_line_id);
    linesOf.get(row.goods_issue_id)?.push({
      ...goodsIssueLineView(row), receivedQty: Number(line?.receivedQty ?? 0), remainingQty: Number(line?.remainingQty ?? 0),
    });
  }
  return linesOf;
}

function supplierWhere(supplierId: number | undefined): Prisma.goods_issueWhereInput {
  if (supplierId === undefined) return {};
  return { destination_type_code: { in: SUPPLIER_DESTINATION_TYPES }, destination_id: supplierId };
}

/**
 * `issued_at` 은 `timestamptz` 다 — 공장 축 없이 로컬 하루 경계를 못 푼다. **UTC 경계**로
 * 자른다(입고 `receiptDateWhere` 선례 · CLAUDE.md 날짜 타임존 캐스팅 금지 · I-4.md §6-4).
 */
function issuedAtWhere(from?: string, to?: string): Prisma.goods_issueWhereInput {
  if (from === undefined && to === undefined) return {};
  const start = from === undefined ? undefined : new Date(`${from}T00:00:00.000Z`);
  const end = to === undefined ? undefined : new Date(`${to}T00:00:00.000Z`);
  if (end) end.setUTCDate(end.getUTCDate() + 1);
  return {
    issued_at: {
      ...(start === undefined ? {} : { gte: start }),
      ...(end === undefined ? {} : { lt: end }),
    },
  };
}

/** 숫자 축에 글자가 섞이면 400 이다 — 그냥 넘기면 Prisma 검증 오류가 500 으로 샌다
 *  (GR 목록 선례 · 계약은 400 미선언 · I-4.md R-9 ⓒ). */
function numeric(name: string, value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const parsed = Number(value);
  if (Number.isInteger(parsed) && parsed >= 0) return parsed;
  throw one(field(name, ERROR_CODE.INVALID, '숫자여야 합니다.'));
}

function isTrue(value: unknown): boolean {
  return value === true || value === 'true';
}

function number(value: unknown): number | undefined {
  if (value === undefined || value === '') return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}
