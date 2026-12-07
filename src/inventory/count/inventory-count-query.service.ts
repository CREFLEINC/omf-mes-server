import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ERROR_CODE, field, one } from '../../common/errors';
import { filter } from '../../common/master';
import { PagedResponse, pageRequest, pagedResponse } from '../../common/pagination';
import { PrismaService } from '../../prisma/prisma.service';
import {
  InventoryCountDetail,
  InventoryCountLineView,
  InventoryCountSummary,
  InventoryCountView,
  inventoryCountLineView,
  inventoryCountView,
} from './inventory-count-view';

export interface InventoryCountQuery {
  warehouseId?: unknown;
  plannedDateFrom?: string;
  plannedDateTo?: string;
  countTypeCode?: string;
  statusCode?: string;
  inProgressOnly?: unknown;
  itemTypeCode?: string[] | string;
  sort?: string;
  page?: unknown;
  size?: unknown;
}

export interface InventoryCountLineQuery {
  locationId?: unknown;
  itemId?: unknown;
  uncountedOnly?: unknown;
  varianceOnly?: unknown;
  page?: unknown;
  size?: unknown;
}

type CountClient = Pick<Prisma.TransactionClient, 'inventory_count' | 'inventory_count_line' | 'inventory_balance' | '$queryRaw'>;

@Injectable()
export class InventoryCountQueryService {
  constructor(private readonly prisma: PrismaService) {}

  async list(query: InventoryCountQuery, terminalPlantId?: bigint): Promise<PagedResponse<InventoryCountView>> {
    const page = pageRequest({ page: number(query.page), size: number(query.size) });
    const where = inventoryCountWhere(query, terminalPlantId);
    const [rows, total] = await Promise.all([
      this.prisma.inventory_count.findMany({
        where,
        orderBy: countOrderBy(query.sort),
        skip: page.skip,
        take: page.take,
      }),
      this.prisma.inventory_count.count({ where }),
    ]);
    return pagedResponse(rows.map(inventoryCountView), total, page);
  }

  async get(inventoryCountId: number): Promise<{ detail: InventoryCountDetail; versionNo: number }> {
    return this.getWithin(this.prisma, inventoryCountId);
  }

  /** 생성·마감은 커밋 전 응답까지 같은 멱등 트랜잭션에서 읽는다. */
  async getWithin(
    prisma: CountClient,
    inventoryCountId: number,
  ): Promise<{ detail: InventoryCountDetail; versionNo: number }> {
    const row = await prisma.inventory_count.findUnique({
      where: { inventory_count_id: inventoryCountId },
    });
    if (row === null) throw new NotFoundException('없는 재고 실사입니다.');
    return {
      detail: {
        inventoryCount: inventoryCountView(row),
        summary: await inventoryCountSummary(prisma, row.inventory_count_id, row.status_code),
      },
      versionNo: row.version_no,
    };
  }

  async lines(
    inventoryCountId: number,
    query: InventoryCountLineQuery,
  ): Promise<PagedResponse<InventoryCountLineView>> {
    return this.linesWithin(this.prisma, inventoryCountId, query);
  }

  /** 위치 치환 응답도 업무·멱등 기록과 같은 트랜잭션에서 만든다. */
  async linesWithin(
    prisma: CountClient,
    inventoryCountId: number,
    query: InventoryCountLineQuery,
  ): Promise<PagedResponse<InventoryCountLineView>> {
    const header = await prisma.inventory_count.findUnique({
      where: { inventory_count_id: inventoryCountId },
      select: { inventory_count_id: true, blind_count: true },
    });
    if (header === null) throw new NotFoundException('없는 재고 실사입니다.');

    const page = pageRequest({ page: number(query.page), size: number(query.size) });
    const settled = boolean(query.varianceOnly)
      ? (await varianceLineStates(prisma, header.inventory_count_id))
        .filter((line) => line.done || line.held)
        .map((line) => line.inventory_count_line_id)
      : [];
    const where = inventoryCountLineWhere(header.inventory_count_id, query, settled);
    const include = {
      item: { select: { item_code: true, item_name: true } },
      lot: { select: { lot_no: true } },
      location: { select: { location_code: true } },
    } as const;
    const [rows, total] = await Promise.all([
      prisma.inventory_count_line.findMany({
        where,
        include,
        orderBy: [{ line_no: 'asc' }, { inventory_count_line_id: 'asc' }],
        skip: page.skip,
        take: page.take,
      }),
      prisma.inventory_count_line.count({ where }),
    ]);
    const live = header.blind_count ? new Map<string, Prisma.Decimal>() : await liveBookOf(prisma, rows);
    return pagedResponse(
      rows.map((row) => inventoryCountLineView(
        row, header.blind_count, row.counted ? undefined : live.get(dimensionOf(row)) ?? new Prisma.Decimal(0))),
      total,
      page,
    );
  }
}

type Dimension = { location_id: bigint; item_id: bigint; lot_id: bigint | null; uom_id: bigint };

const dimensionOf = (row: Dimension): string =>
  `${String(row.location_id)}:${String(row.item_id)}:${String(row.lot_id)}:${String(row.uom_id)}`;

/**
 * 아직 세지 않은 줄의 장부는 «지금 재고»다(omf-all-around#411) — 개시 때 찍은 값을 보이면 그 사이 움직인 재고와
 * 다른 차이를 화면이 계산한다. 저장할 때도 서버가 그 순간 재고로 다시 읽는다.
 */
async function liveBookOf(
  prisma: CountClient,
  rows: (Dimension & { counted: boolean })[],
): Promise<Map<string, Prisma.Decimal>> {
  const uncounted = rows.filter((row) => !row.counted);
  if (uncounted.length === 0) return new Map();
  const sums = await prisma.inventory_balance.groupBy({
    by: ['location_id', 'item_id', 'lot_id', 'uom_id'],
    where: {
      location_id: { in: [...new Set(uncounted.map((row) => row.location_id))] },
      item_id: { in: [...new Set(uncounted.map((row) => row.item_id))] },
    },
    _sum: { on_hand_qty: true },
  });
  return new Map(sums.map((sum) => [dimensionOf(sum), sum._sum.on_hand_qty ?? new Prisma.Decimal(0)]));
}

export function inventoryCountWhere(query: InventoryCountQuery, terminalPlantId?: bigint): Prisma.inventory_countWhereInput {
  const warehouseId = numeric('warehouseId', query.warehouseId);
  const itemTypes = codeList(query.itemTypeCode);
  const and: Prisma.inventory_countWhereInput[] = [
    ...(boolean(query.inProgressOnly) ? [{ status_code: 'IN_PROGRESS' }] : []),
    // 범위는 DB 에 적지 않는다(#375 결정 12-02) — 담긴 품목의 유형으로 가른다. 섞인 옛 실사는 두 메뉴에 다 보인다.
    ...(itemTypes === undefined
      ? []
      : [{ inventory_count_line: { some: { item: { item_type_code: { in: itemTypes } } } } }]),
  ];
  return {
    ...(terminalPlantId === undefined ? {} : { warehouse: { plant_id: terminalPlantId } }),
    ...filter('warehouse_id', warehouseId),
    ...(query.countTypeCode === undefined ? {} : { count_type_code: query.countTypeCode }),
    ...(query.statusCode === undefined ? {} : { status_code: query.statusCode }),
    ...(and.length === 0 ? {} : { AND: and }),
    ...plannedDateWhere(query.plannedDateFrom, query.plannedDateTo),
  };
}

/**
 * `settled` — 차이를 더 조정하지 않을 줄(`varianceLineStates` 의 done · held). 차이만 볼 때 뺀다.
 */
export function inventoryCountLineWhere(
  inventoryCountId: bigint,
  query: InventoryCountLineQuery,
  settled: bigint[] = [],
): Prisma.inventory_count_lineWhereInput {
  const locationId = numeric('locationId', query.locationId);
  const itemId = numeric('itemId', query.itemId);
  const filters: Prisma.inventory_count_lineWhereInput[] = [];
  if (boolean(query.uncountedOnly)) filters.push({ counted: false });
  if (boolean(query.varianceOnly)) {
    // 조정이 잡았거나 이미 반영한 차이는 뺀다(omf-all-around#411 · #451) — 실사 차이 조정 창이 같은 차이를 다시 싣지 않게.
    filters.push({
      counted: true,
      variance_qty: { not: 0 },
      ...(settled.length === 0 ? {} : { inventory_count_line_id: { notIn: settled } }),
    });
  }
  return {
    inventory_count_id: inventoryCountId,
    ...filter('location_id', locationId),
    ...filter('item_id', itemId),
    ...(filters.length === 0 ? {} : { AND: filters }),
  };
}

/** 상세과 close가 같은 판정을 공유한다. close는 잠근 tx를 넘긴다. */
export async function inventoryCountSummary(
  prisma: CountClient,
  inventoryCountId: bigint,
  statusCode: string,
): Promise<InventoryCountSummary> {
  const base = { inventory_count_id: inventoryCountId };
  const variance = { ...base, counted: true, variance_qty: { not: 0 } };
  const [plannedCount, countedCount, varianceCount, states] = await Promise.all([
    prisma.inventory_count_line.count({ where: base }),
    prisma.inventory_count_line.count({ where: { ...base, counted: true } }),
    prisma.inventory_count_line.count({ where: variance }),
    varianceLineStates(prisma, inventoryCountId),
  ]);
  const unadjustedVarianceCount = states.filter((line) => !line.done).length;
  const uncountedCount = plannedCount - countedCount;
  const closeBlockedReasonCode = blockedReason(statusCode, uncountedCount, unadjustedVarianceCount);
  return {
    plannedCount,
    countedCount,
    uncountedCount,
    varianceCount,
    closable: closeBlockedReasonCode === null,
    closeBlockedReasonCode,
  };
}

export interface VarianceLineState {
  inventory_count_line_id: bigint;
  /** 마지막으로 센 뒤 반영된 조정이 지금 차이만큼을 맞췄다 — 그 차이는 끝났다. */
  done: boolean;
  /** 결재 전 · 결재 중 · 승인된(반영 전) 등록 조정이 잡고 있다(반려로 끝난 전표는 잡지 않는다). */
  held: boolean;
}

/**
 * 차이 있는 센 줄마다 조정 상태(omf-all-around#451). 반영한 조정이 있어도 그 뒤 다시 세어 생긴 차이는 끝나지 않았다 —
 * 다시 세면 장부를 지금 재고(반영 포함)로 다시 읽으므로, 남은 차이는 새 조정이 필요하다.
 * 「센 뒤 반영」은 반영한 순간(`updated_at` — 반영이 등록 전표의 마지막 쓰기다)을 센 때와 대 본다. `adjusted_at` 은 사람이 고치는
 * 업무 시각(분 단위)이라 쓰지 않는다. 그 전표가 이 줄에 실은 수량이 지금 차이와 같아야 한다 — 시각이 어긋나도 옛 반영이
 * 새 차이를 끝낸 것으로 보이지 않게. 아니라고 잘못 보면 그 줄이 조정 창에 다시 실리고, 등록 직전 장부 검사가 장부를 지금
 * 재고로 다시 맞춰 차이를 없앤다(`refreshStaleCountBooks`) — 두 번 반영되지는 않는다.
 * 결재 판정은 `countLineHolds` 와 같다 — 진행 중 · 승인이 하나라도 있거나 결재가 없으면 잡고, 반려만 있으면 놓는다.
 */
export async function varianceLineStates(
  prisma: Pick<Prisma.TransactionClient, '$queryRaw'>,
  inventoryCountId: bigint,
): Promise<VarianceLineState[]> {
  return prisma.$queryRaw<VarianceLineState[]>`
    SELECT c.inventory_count_line_id,
           EXISTS (SELECT 1
                     FROM inventory.inventory_adjustment_line al
                     JOIN inventory.inventory_adjustment a ON a.inventory_adjustment_id = al.inventory_adjustment_id
                    WHERE al.inventory_count_line_id = c.inventory_count_line_id
                      AND a.status_code = 'POSTED'
                      AND a.updated_at >= c.counted_at
                      AND (SELECT SUM(same.adjustment_qty)
                             FROM inventory.inventory_adjustment_line same
                            WHERE same.inventory_adjustment_id = a.inventory_adjustment_id
                              AND same.inventory_count_line_id = c.inventory_count_line_id) = c.variance_qty) AS done,
           EXISTS (SELECT 1
                     FROM inventory.inventory_adjustment_line al
                     JOIN inventory.inventory_adjustment a ON a.inventory_adjustment_id = al.inventory_adjustment_id
                    WHERE al.inventory_count_line_id = c.inventory_count_line_id
                      AND a.status_code = 'REGISTERED'
                      AND (NOT EXISTS (SELECT 1 FROM app.approval_request r
                                        WHERE r.target_type_code = 'INVENTORY_ADJUSTMENT'
                                          AND r.approval_type_code = 'INVENTORY_ADJUSTMENT'
                                          AND r.target_id = a.inventory_adjustment_id)
                           OR EXISTS (SELECT 1 FROM app.approval_request r
                                       WHERE r.target_type_code = 'INVENTORY_ADJUSTMENT'
                                         AND r.approval_type_code = 'INVENTORY_ADJUSTMENT'
                                         AND r.target_id = a.inventory_adjustment_id
                                         AND r.status_code IN ('PENDING', 'APPROVED')))) AS held
      FROM inventory.inventory_count_line c
     WHERE c.inventory_count_id = ${inventoryCountId}
       AND c.counted
       AND c.variance_qty <> 0`;
}

export function blockedReason(
  statusCode: string,
  uncountedCount: number,
  unadjustedVarianceCount: number,
): string | null {
  if (statusCode === 'COMPLETED') return ERROR_CODE.ALREADY_CLOSED;
  if (statusCode !== 'IN_PROGRESS') return ERROR_CODE.STATE_LOCKED;
  if (uncountedCount > 0) return ERROR_CODE.COUNT_REMAINING;
  if (unadjustedVarianceCount > 0) return ERROR_CODE.VARIANCE_UNADJUSTED;
  return null;
}

function plannedDateWhere(from?: string, to?: string): Prisma.inventory_countWhereInput {
  if (from === undefined && to === undefined) return {};
  return {
    planned_date: {
      ...(from === undefined ? {} : { gte: new Date(`${from}T00:00:00.000Z`) }),
      ...(to === undefined ? {} : { lte: new Date(`${to}T00:00:00.000Z`) }),
    },
  };
}

function numeric(name: string, value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const parsed = Number(value);
  if (Number.isInteger(parsed) && parsed >= 0) return parsed;
  throw one(field(name, ERROR_CODE.INVALID, '숫자여야 합니다.'));
}

function number(value: unknown): number | undefined {
  if (value === undefined || value === '') return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function codeList(raw: string[] | string | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  const codes = (Array.isArray(raw) ? raw : raw.split(',')).filter((code) => code !== '');
  return codes.length === 0 ? undefined : codes;
}

function boolean(value: unknown): boolean {
  return value === true || value === 'true';
}

/**
 * 실사 목록 정렬 — 계획일만, `,asc` · `,desc`(omf-all-around#393). 열만 주거나 없으면 내림차순(최근 먼저)이다.
 * 값의 범위는 계약 입구 검사가 이미 거른다. 같은 계획일은 실사 id 가 같은 방향으로 뒤를 잇는다(쪽 넘김에서 겹치거나 빠지지 않게).
 */
function countOrderBy(sort: string | undefined): Prisma.inventory_countOrderByWithRelationInput[] {
  const direction = sort === 'plannedDate,asc' ? 'asc' : 'desc';
  return [{ planned_date: direction }, { inventory_count_id: direction }];
}
