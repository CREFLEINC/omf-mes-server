import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE } from '../../common/errors';
import { PageMeta, PageRequest, pageRequest } from '../../common/pagination';
import { branchIds } from '../../mdm/logistics/location-hierarchy';
import { localDate } from '../../planning/production-plan/plan-window';
import { PrismaService } from '../../prisma/prisma.service';
import { MaterialItemRow, materialItemsQuery } from '../material-stock/material-items-query';
import { materialNeeds } from '../material-stock/material-need';
import {
  BalanceFilters,
  BalanceSort,
  BalanceSortField,
  GroupBy,
  SORT_FIELDS,
  assertScoped,
  balancePageQuery,
  balanceRowsQuery,
  balanceSummaryQuery,
  hasStockCondition,
  parseBalanceSort,
  unstockedItemConditions,
} from './balance-query';
import { unpickedRequestQty } from './unpicked-request';

/**
 * 재고 잔액 — 원장의 «지금». 화면은 `W-01-07`(재고 현황)·`M-01-04`(현장 조회)가 쓴다.
 *
 * ⛔ 잔액은 posting 이 쌓은 결과이고 이 서비스는 읽기만 한다 — 잔액을 직접 고치는 길은
 * 어디에도 없다(결정 08 · 정정은 역트랜잭션이다).
 */

export interface BalanceQuery {
  plantId?: number; warehouseId?: number; itemId?: number; lotId?: number; locationId?: number; scopeLocationId?: number;
  inboundLotId?: number; inboundLotNo?: string; lotNo?: string;
  groupBy?: string;
  qualityStatusCode?: string; inventoryStatusCode?: string;
  ownershipTypeCode?: string; mesCategoryCode?: string;
  includeZero?: boolean | string; heldOnly?: boolean | string; blockedOnly?: boolean | string;
  itemTypeCode?: string[] | string; actionPendingOnly?: boolean | string;
  expiryDateTo?: string; expiryWithinDays?: number;
  lastTransactionDateFrom?: string; lastTransactionDateTo?: string;
  finishedItemId?: number; includeUnstocked?: boolean | string; q?: string;
  sort?: string;
  page?: number; size?: number;
}

/** 계약 `InventoryBalance` 와 동형. 접힌 축은 비어 온다. */
export interface BalanceView {
  groupBy: GroupBy;
  inventoryBalanceId: number | null;
  legalEntityId: number | null;
  businessUnitId: number | null;
  plantId: number | null;
  warehouseId: number | null;
  locationId: number | null;
  itemId: number;
  lotId: number | null;
  qualityStatusCode: string | null;
  inventoryStatusCode: string | null;
  ownershipTypeCode: string;
  ownerPartnerId: number | null;
  onHandQty: number;
  reservedQty: number;
  pickedQty: number;
  blockedQty: number;
  /** 「실재고 부족」으로 묶은 수량 — 보류에 넣지 않는다. */
  shortageQty: number;
  availableQty: number;
  /** 이동 중 — 보유 · 가용에 넣지 않는다(사용자 결정 2026-12-20). */
  inTransitQty: number;
  uomId: number;
  heldLotCount: number;
  lastTransactionAt: string | null;
  earliestExpiryDate: string | null;
  itemCode: string;
  itemName: string;
  itemSpec: string | null;
  lotNo: string | null;
  /** 선입선출 피킹이 따르는 순서 — 줄의 LOT 이 하나일 때만 있다(`lotNo` 와 같은 조건). */
  lotCreatedAt: string | null;
  locationCode: string | null;
  warehouseName: string | null;
  locationName: string | null;
  locationAliasName: string | null;
  /** `groupBy=LOT` 줄에만 — 입하 LOT 이 없는 LOT(생산 등)·LOT 무관 재고는 null. */
  inboundLotId?: number | null;
  inboundLotNo?: string | null;
  /** 출고 요청에서 아직 집지 않은 양 — 품목 줄(`groupBy=ITEM`)에만 세고 나머지는 null 이다. */
  unpickedRequestQty: number | null;
  /** 재고 없는 줄(`includeUnstocked`)에만 싣는다. */
  unstocked?: true;
}

/** 계약 `InventoryBalanceSummary` — ⚠ 페이지가 아니라 필터 «전체» 기준이다. */
interface BalanceSummary {
  itemCount: number;
  lotCount: number;
  onHandQty: number;
  availableQty: number;
  blockedQty: number;
  /** 「실재고 부족」으로 묶은 수량 — 보류에 넣지 않는다. */
  shortageQty: number;
  inTransitQty: number;
  asOf: string;
}

export interface BalanceResponse {
  summary: BalanceSummary;
  items: BalanceView[];
  page: PageMeta;
  expiryUnknownCount: number;
}

/**
 * ⚠ `manufacturedAt` 은 계약 `InventoryBalance` 에 «없는» 칸인데 정렬 축에는 있다
 * (`sort=manufacturedAt`). 응답에 실으면 계약에 없는 것을 내리는 셈이라, 안에서만 들고
 * 다니다 마지막에 뗀다.
 */
type SortableRow = BalanceView & { manufacturedAt: string | null };

/** 정렬 축이 붙는 칸 — 접힌 줄에서는 비어 있을 수 있어 전부 「없으면 뒤」로 다룬다. */
type SortKey = { of: (row: SortableRow) => string | number | null; text: boolean };

const SORT_KEYS: Record<BalanceSortField, SortKey> = {
  itemCode: { of: (r) => r.itemCode, text: true },
  lotNo: { of: (r) => r.lotNo, text: true },
  locationCode: { of: (r) => r.locationCode, text: true },
  onHandQty: { of: (r) => r.onHandQty, text: false },
  availableQty: { of: (r) => r.availableQty, text: false },
  earliestExpiryDate: { of: (r) => r.earliestExpiryDate, text: true },
  manufacturedAt: { of: (r) => r.manufacturedAt, text: true },
  lotCreatedAt: { of: (r) => r.lotCreatedAt, text: true },
  // ISO 시각 글자라 글자 순서가 곧 시간 순서다.
  lastTransactionAt: { of: (r) => r.lastTransactionAt, text: true },
};

interface BalancePage {
  shown: SortableRow[];
  total: number;
  unstockedCount: number;
}

type RawRow = Record<string, unknown> & { manufactured_at: Date | null };

/** 재고 없는 줄의 소유 구분 — 「자사 재고가 0」이라는 줄이다(전기가 자사 재고에 쓰는 값). */
const OWNED = 'OWNED';

@Injectable()
export class InventoryBalanceService {
  constructor(private readonly prisma: PrismaService) {}

  async list(query: BalanceQuery, terminalPlantId?: bigint): Promise<BalanceResponse> {
    const filters = await this.filtersOf(query, terminalPlantId);
    const groupBy = assertGroupBy(query.groupBy);
    const sort = assertSort(query.sort);
    const page = pageRequest({ page: loose(query.page), size: loose(query.size) });

    const summaryQuery = balanceSummaryQuery(groupBy, filters);
    const [{ shown, total, unstockedCount }, summaryRows] = await Promise.all([
      bool(query.includeUnstocked) === true ? this.pageWithUnstocked(filters, groupBy, sort, page) : this.page(filters, groupBy, sort, page),
      this.prisma.$queryRawUnsafe<RawRow[]>(summaryQuery.sql, ...summaryQuery.params),
    ]);
    // 쪽에 실리는 품목만 센다 — 이 값은 정렬 · 요약에 쓰지 않는다.
    const unpicked = groupBy === 'ITEM' && shown.length > 0
      ? await unpickedRequestQty(this.prisma, { plantId: filters.plantId, warehouseId: filters.warehouseId, itemIds: [...new Set(shown.map((row) => BigInt(row.itemId)))] })
      : null;

    const s = summaryRows[0] ?? {};
    return {
      summary: {
        itemCount: int(s.item_count) + unstockedCount,
        lotCount: int(s.lot_count),
        onHandQty: num(s.on_hand_qty),
        availableQty: num(s.available_qty),
        blockedQty: num(s.blocked_qty),
        shortageQty: num(s.shortage_qty),
        inTransitQty: num(s.in_transit_qty),
        // 「서버 집계 기준 시각 — 브라우저 수신 시각이 아니다」(계약 · 공유계약 L-5).
        asOf: new Date().toISOString(),
      },
      items: shown.map((row) => ({
        ...stripSortOnly(row),
        unpickedRequestQty: unpicked === null ? null : (unpicked.get(BigInt(row.itemId))?.toNumber() ?? 0),
      })),
      page: { page: page.page, size: page.size, total },
      expiryUnknownCount: int(s.expiry_unknown_count),
    };
  }

  private async page(filters: BalanceFilters, groupBy: GroupBy, sort: BalanceSort | undefined, page: PageRequest): Promise<BalancePage> {
    const built = balancePageQuery(groupBy, filters, sort, page);
    const raw = await this.prisma.$queryRawUnsafe<RawRow[]>(built.sql, ...built.params);
    return { shown: raw.filter((row) => row.item_id !== null).map((row) => view(row, groupBy)), total: int(raw[0]?.total), unstockedCount: 0 };
  }

  /** 재고 없는 줄은 잔액 줄에 나온 품목을 모두 알아야 정해진다 — 다 읽어 섞고 정렬한 뒤 자른다. */
  private async pageWithUnstocked(filters: BalanceFilters, groupBy: GroupBy, sort: BalanceSort | undefined, page: PageRequest): Promise<BalancePage> {
    const built = balanceRowsQuery(groupBy, filters);
    const items = (await this.prisma.$queryRawUnsafe<RawRow[]>(built.sql, ...built.params)).map((row) => view(row, groupBy));
    const unstocked = await this.unstocked(filters, groupBy, items);
    items.push(...unstocked);
    items.sort(sorter(sort));
    return { shown: items.slice(page.skip, page.skip + page.take), total: items.length, unstockedCount: unstocked.length };
  }

  /**
   * 창고의 위치별 잔액 전부 — `groupBy=LOCATION` 줄과 같은 값 · 같은 기본 순서다. 아직 도착하지 않은 줄(보유 0 · 이동 중)은
   * 그 위치에 없는 재고라 뺀다. 위치별 재고 목록이 위치와 합친다.
   */
  async arrivedByLocation(scope: { plantId: bigint; warehouseId: number; qualityStatusCode?: string }): Promise<BalanceView[]> {
    // 기준일은 유효기한 조건에만 쓰인다 — 이 조회에는 없다.
    const built = balanceRowsQuery('LOCATION', { ...scope, today: '' });
    const raw = await this.prisma.$queryRawUnsafe<RawRow[]>(built.sql, ...built.params);
    return raw
      .map((row) => view(row, 'LOCATION'))
      .filter((row) => row.onHandQty !== 0 || row.inTransitQty <= 0)
      .sort(sorter(undefined))
      .map(stripSortOnly);
  }

  /**
   * 질의를 필터로 옮기며 숫자 축을 가른다. 「임박」의 기준일은 **공장 로컬 오늘**이다 —
   * 창고를 주면 그 창고의 공장, 아니면 거르는 공장으로 푼다(CLAUDE.md · `plant.timezone_code`).
   *
   * ⚠ 범위 검사는 단말 공장을 덮어쓰기 «전»에 한다 — 단말은 늘 공장이 있어 덮은 뒤에 보면
   * 아무 조건 없는 단말 조회가 공장 전체로 열린다. 단말이 보낸 `plantId` 는 범위로만 세고
   * 거르는 공장은 단말 공장이다(사용자 결정 2026-12-22).
   */
  private async filtersOf(query: BalanceQuery, terminalPlantId?: bigint): Promise<BalanceFilters> {
    const queryPlantId = assertId('plantId', query.plantId);
    const scopeLocationId = assertId('scopeLocationId', query.scopeLocationId);
    // pick 을 앞에 둔다 — 질의의 plantId(number) 타입이 뒤에서 덮이지 않게.
    const scope = {
      ...pick(query, 'inboundLotNo'),
      plantId: queryPlantId === undefined ? undefined : BigInt(queryPlantId),
      warehouseId: assertId('warehouseId', query.warehouseId),
      itemId: assertId('itemId', query.itemId),
      lotId: assertId('lotId', query.lotId),
      locationId: assertId('locationId', query.locationId),
      ...(scopeLocationId === undefined ? {} : { locationIds: await branchIds(this.prisma, scopeLocationId) }),
      inboundLotId: assertId('inboundLotId', query.inboundLotId),
    };
    assertScoped(scope);
    const plantId = terminalPlantId ?? scope.plantId;
    const finishedItemId = assertId('finishedItemId', query.finishedItemId);
    if ((finishedItemId !== undefined || bool(query.includeUnstocked) === true) && plantId === undefined) {
      throw new ContractException(HttpStatus.BAD_REQUEST, [
        { scope: 'field', field: 'plantId', code: ERROR_CODE.REQUIRED, message: '완제품 조건과 재고 없는 줄은 공장을 함께 보내야 합니다.' },
      ]);
    }
    const movedFrom = optionalDate('lastTransactionDateFrom', query.lastTransactionDateFrom);
    const movedTo = optionalDate('lastTransactionDateTo', query.lastTransactionDateTo);
    const hasPeriod = movedFrom !== undefined || movedTo !== undefined;
    if (hasPeriod && plantId === undefined && scope.warehouseId === undefined) {
      throw badRequest('plantId', '기간 조건은 공장이나 창고를 함께 보내야 합니다.');
    }
    const timezone = await this.timezoneOf(scope.warehouseId, plantId);
    const today = localDate(new Date(), timezone);
    const itemIds = await this.materialsOf(plantId, finishedItemId, today);
    const q = query.q?.trim();
    const lotNo = query.lotNo?.trim();
    return {
      ...pick(query, 'qualityStatusCode', 'inventoryStatusCode', 'ownershipTypeCode', 'mesCategoryCode'),
      ...scope,
      plantId,
      includeZero: bool(query.includeZero),
      heldOnly: bool(query.heldOnly),
      blockedOnly: bool(query.blockedOnly),
      itemTypeCode: list(query.itemTypeCode),
      actionPendingOnly: bool(query.actionPendingOnly),
      ...(query.expiryDateTo === undefined
        ? {}
        : { expiryDateTo: assertDateString('expiryDateTo', query.expiryDateTo) }),
      expiryWithinDays: assertId('expiryWithinDays', query.expiryWithinDays),
      ...(hasPeriod ? { moved: { from: movedFrom, to: movedTo, timezone } } : {}),
      ...(itemIds === undefined ? {} : { itemIds }),
      ...(q === undefined || q === '' ? {} : { q }),
      ...(lotNo === undefined || lotNo === '' ? {} : { lotNo }),
      today,
    };
  }

  /** 완제품의 자재 — 자재별 재고 목록이 그 완제품으로 싣는 줄과 같은 품목이다(소요량 0 인 「필요 없음」 포함). */
  private async materialsOf(plantId: bigint | undefined, finishedItemId: number | undefined, today: string): Promise<bigint[] | undefined> {
    if (plantId === undefined || finishedItemId === undefined) return undefined;
    const needs = await materialNeeds(this.prisma, {
      plantId, finishedItemId: BigInt(finishedItemId), productionQty: new Prisma.Decimal(1), today,
    });
    if (needs === null) throw badRequest('finishedItemId', '이 공장에 기본 BOM 이 없는 품목입니다.');
    return [...needs.keys()];
  }

  /**
   * 재고 없는 줄 — 대상 자재 가운데 잔액 줄로 나오지 않은 것을 품목마다 수량 0 한 줄로 싣는다.
   * 재고에 거는 조건이 오면 싣지 않는다(LOT 도 품질도 없는 줄이라 어느 조건에도 맞지 않는다).
   */
  private async unstocked(filters: BalanceFilters, groupBy: GroupBy, shown: SortableRow[]): Promise<SortableRow[]> {
    if (filters.plantId === undefined || hasStockCondition(filters)) return [];
    const shownItemIds = [...new Set(shown.map((row) => row.itemId))];
    const built = materialItemsQuery(
      { plantId: filters.plantId, warehouseId: filters.warehouseId, itemIds: filters.itemIds },
      (conditions) => unstockedItemConditions(conditions, filters, shownItemIds),
    );
    const rows = await this.prisma.$queryRawUnsafe<MaterialItemRow[]>(built.sql, ...built.params);
    return rows.map((row) => ({
      ...view({ item_id: row.item_id, item_code: row.item_code, item_name: row.item_name, erp_spec: row.erp_spec, uom_id: row.base_uom_id, ownership_type_code: OWNED, manufactured_at: null }, groupBy),
      unstocked: true,
    }));
  }

  private async timezoneOf(warehouseId: number | undefined, plantId: bigint | undefined): Promise<string> {
    const plant =
      warehouseId !== undefined
        ? (
            await this.prisma.warehouse.findUnique({
              where: { warehouse_id: warehouseId },
              select: { plant: { select: { timezone_code: true } } },
            })
          )?.plant ?? null
        : plantId !== undefined
          ? await this.prisma.plant.findUnique({ where: { plant_id: plantId }, select: { timezone_code: true } })
          : null;
    return plant?.timezone_code ?? 'UTC';
  }
}

/**
 * ⛔ 값이 없는 줄은 «방향과 무관하게» 뒤로 보낸다 — 유효기한 없는 LOT 을 섞으면 FEFO
 * 순서가 거짓말을 한다(공유계약 L-10 · M-04-01 §5-2). 접힌 줄의 `lotNo` 도 같다.
 */
export function sorter(sort: BalanceSort | undefined): (a: SortableRow, b: SortableRow) => number {
  const byCode = (a: SortableRow, b: SortableRow): number =>
    a.itemCode.localeCompare(b.itemCode) ||
    (a.lotNo ?? '').localeCompare(b.lotNo ?? '') ||
    (a.locationCode ?? '').localeCompare(b.locationCode ?? '') ||
    byGroupKey(a, b);
  if (sort === undefined) return byCode;

  const key = SORT_KEYS[sort.field];
  const descending = sort.descending;
  return (a, b) => {
    const left = key.of(a);
    const right = key.of(b);
    if (left === null && right === null) return byCode(a, b);
    if (left === null) return 1;
    if (right === null) return -1;
    const compared = key.text
      ? String(left).localeCompare(String(right))
      : Number(left) - Number(right);
    return (descending ? -compared : compared) || byCode(a, b);
  };
}

/**
 * 코드가 같은 줄(소유 구분만 다른 줄 등)의 순서 — SQL 의 묶는 키 순서 · 오름차순 · 없으면 뒤다. 예전에는 SQL 이 이 순서로
 * 내려 보내 안정 정렬이 그 순서를 지켰는데, 묶은 뒤 마스터를 붙이면서 SQL 이 내리는 순서가 정해지지 않게 되었다.
 */
function byGroupKey(a: SortableRow, b: SortableRow): number {
  const code = a.ownershipTypeCode < b.ownershipTypeCode ? -1 : a.ownershipTypeCode > b.ownershipTypeCode ? 1 : 0;
  return (
    a.itemId - b.itemId ||
    code ||
    nullsLast(a.ownerPartnerId, b.ownerPartnerId) ||
    nullsLast(a.lotId, b.lotId) ||
    nullsLast(a.warehouseId, b.warehouseId) ||
    nullsLast(a.locationId, b.locationId)
  );
}

function nullsLast(a: number | null, b: number | null): number {
  if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
  return a - b;
}

function view(row: RawRow, groupBy: GroupBy): SortableRow {
  return {
    groupBy,
    inventoryBalanceId: id(row.inventory_balance_id),
    legalEntityId: id(row.legal_entity_id),
    businessUnitId: id(row.business_unit_id),
    plantId: id(row.plant_id),
    warehouseId: id(row.warehouse_id),
    locationId: id(row.location_id),
    itemId: Number(row.item_id),
    lotId: id(row.lot_id),
    qualityStatusCode: text(row.quality_status_code),
    inventoryStatusCode: text(row.inventory_status_code),
    ownershipTypeCode: String(row.ownership_type_code),
    ownerPartnerId: id(row.owner_partner_id),
    onHandQty: num(row.on_hand_qty),
    reservedQty: num(row.reserved_qty),
    pickedQty: num(row.picked_qty),
    blockedQty: num(row.blocked_qty),
    shortageQty: num(row.shortage_qty),
    availableQty: num(row.available_qty),
    inTransitQty: num(row.in_transit_qty),
    uomId: Number(row.uom_id),
    heldLotCount: int(row.held_lot_count),
    lastTransactionAt: row.last_transaction_at instanceof Date ? row.last_transaction_at.toISOString() : null,
    earliestExpiryDate: dateOnly(row.earliest_expiry_date),
    itemCode: String(row.item_code),
    itemName: String(row.item_name),
    itemSpec: text(row.erp_spec),
    lotNo: text(row.lot_no),
    lotCreatedAt: row.lot_created_at instanceof Date ? row.lot_created_at.toISOString() : null,
    locationCode: text(row.location_code),
    warehouseName: text(row.warehouse_name),
    locationName: text(row.location_name),
    locationAliasName: text(row.location_alias_name),
    ...(groupBy === 'LOT' ? { inboundLotId: id(row.inbound_lot_id), inboundLotNo: text(row.inbound_lot_no) } : {}),
    unpickedRequestQty: null,
    // 계약에 없는 칸이라 응답에 싣지 않고 정렬에만 쓴다.
    manufacturedAt: row.manufactured_at instanceof Date ? row.manufactured_at.toISOString() : null,
  };
}

/** 계약에 없는 정렬용 칸을 뗀다 — 밖으로는 계약이 적은 것만 나간다. */
function stripSortOnly(row: SortableRow): BalanceView {
  const { manufacturedAt: _sortOnly, ...contractShape } = row;
  return contractShape;
}

function assertGroupBy(value: string | undefined): GroupBy {
  if (value === undefined) return 'ITEM';
  if (value === 'ITEM' || value === 'LOT' || value === 'LOCATION') return value;
  throw badRequest('groupBy', 'ITEM · LOT · LOCATION 중 하나입니다.');
}

function assertSort(value: string | undefined): BalanceSort | undefined {
  if (value === undefined) return undefined;
  const parsed = parseBalanceSort(value);
  if (parsed !== null) return parsed;
  // 「지정된 열만 받는다」(계약 · 공유계약 L-4) — 임의 열 정렬은 인덱스가 없다.
  throw badRequest('sort', `${SORT_FIELDS.join(' · ')} 중 하나이고, 뒤에 ,asc · ,desc 를 붙일 수 있습니다.`);
}

function optionalDate(field: string, value: string | undefined): string | undefined {
  return value === undefined || value === '' ? undefined : assertDateString(field, value);
}

function assertDateString(field: string, value: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`))) return value;
  throw badRequest(field, 'YYYY-MM-DD 형식입니다.');
}

/** 숫자 축 — 글자가 섞이면 400 이다(그냥 넘기면 SQL 캐스팅이 500 으로 샌다). */
function assertId(field: string, value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const parsed = Number(value);
  if (Number.isInteger(parsed) && parsed >= 0) return parsed;
  throw badRequest(field, '숫자여야 합니다.');
}

function badRequest(field: string, message: string): ContractException {
  return new ContractException(HttpStatus.BAD_REQUEST, [
    { scope: 'field', field, code: ERROR_CODE.INVALID, message },
  ]);
}

function pick<T extends object, K extends keyof T>(source: T, ...keys: K[]): Partial<T> {
  const out: Partial<T> = {};
  for (const key of keys) if (source[key] !== undefined) out[key] = source[key];
  return out;
}

function list(value: string[] | string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  const codes = (Array.isArray(value) ? value : value.split(',')).filter((code) => code !== '');
  return codes.length === 0 ? undefined : codes;
}

function bool(value: boolean | string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'boolean') return value;
  return value === 'true' ? true : value === 'false' ? false : undefined;
}

function loose(value: unknown): number | undefined {
  if (value === undefined || value === '') return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function id(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

function text(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function num(value: unknown): number {
  return value === null || value === undefined ? 0 : Number(value);
}

function int(value: unknown): number {
  return value === null || value === undefined ? 0 : Number(value);
}

/** `@db.Date` 는 UTC 자정으로 온다 — 시각을 붙이면 하루가 어긋난다. */
function dateOnly(value: unknown): string | null {
  return value instanceof Date ? value.toISOString().slice(0, 10) : null;
}
