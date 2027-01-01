import { HttpStatus } from '@nestjs/common';

import { ContractException, ERROR_CODE, ErrorItem } from '../../common/errors';
import { inboundLotFamilySql, inboundLotOfSql } from '../../core/lot';
import { lotActionPendingSql } from '../../quality/disposition/disposition-pending';
import { HAS_QTY_SQL, INVENTORY_AVAILABLE, LOT_JUDGED_QUALITIES, LOT_NORMAL, QUALITY_NORMAL } from '../../core/picking/picking-generation';

/**
 * 잔액 집계 SQL 을 짓는다.
 *
 * ⛔ **왜 raw SQL 인가.** 축을 접어 합치면서 `itemCode`·`lotNo` 같은 «마스터 조인 열»로
 * 정렬해야 하는데 Prisma `groupBy` 로는 그 열을 만질 수 없다. 요약도 페이지가 아니라
 * 필터 전체 기준이라 같은 조건을 두 번 쓴다 — 조건을 한 자리에서 짓는 편이 안전하다.
 *
 * ⛔ 식별자(표·열 이름)는 **이 파일의 상수에서만** 온다. 요청 값은 전부 파라미터로 묶는다.
 */

export type GroupBy = 'ITEM' | 'LOT' | 'LOCATION';

export const SORT_FIELDS = [
  'itemCode',
  'lotNo',
  'locationCode',
  'onHandQty',
  'availableQty',
  'earliestExpiryDate',
  'manufacturedAt',
  'lotCreatedAt',
  'lastTransactionAt',
] as const;
export type BalanceSortField = (typeof SORT_FIELDS)[number];

/**
 * 열만 주면 그 열의 기본 방향이고, `,asc` · `,desc` 를 붙이면 그 방향이다(omf-all-around#379 — 머리글로 오름 · 내림을
 * 바꾼다). 열만 주던 종전 요청은 그대로 같은 순서다.
 */
const SORTS: readonly string[] = SORT_FIELDS.flatMap((field) => [field, `${field},asc`, `${field},desc`]);

export interface BalanceSort {
  field: BalanceSortField;
  descending: boolean;
}

/** 열만 줄 때 큰 것 · 최근 것이 먼저인 열. 나머지는 오름차순이 기본이다. */
const DESCENDING_BY_DEFAULT: ReadonlySet<BalanceSortField> = new Set(['onHandQty', 'availableQty', 'lastTransactionAt']);

export function parseBalanceSort(value: string): BalanceSort | null {
  if (!SORTS.includes(value)) return null;
  const [name, direction] = value.split(',');
  const field = name as BalanceSortField;
  return {
    field,
    descending: direction === undefined ? DESCENDING_BY_DEFAULT.has(field) : direction === 'desc',
  };
}

/**
 * 묶는 키. ⛔ 소유 구분(`ownership_type_code`·`owner_partner_id`)은 **어떤 축에서도 합치지
 * 않는다**(계약) — 남의 물건과 우리 물건이 한 줄이 되면 잔액이 거짓말을 한다.
 */
const GROUP_KEYS: Record<GroupBy, string[]> = {
  ITEM: ['b.item_id', 'b.ownership_type_code', 'b.owner_partner_id'],
  LOT: ['b.item_id', 'b.ownership_type_code', 'b.owner_partner_id', 'b.lot_id'],
  LOCATION: [
    'b.item_id',
    'b.ownership_type_code',
    'b.owner_partner_id',
    'b.lot_id',
    'b.warehouse_id',
    'b.location_id',
  ],
};

/** 키가 아닌 축 — 그 줄 안에서 값이 하나뿐일 때만 싣고, 여럿이면 비운다. */
const FOLDABLE = [
  'legal_entity_id',
  'business_unit_id',
  'plant_id',
  'warehouse_id',
  'location_id',
  'lot_id',
  'quality_status_code',
  'inventory_status_code',
] as const;

export interface BalanceFilters {
  plantId?: bigint;
  warehouseId?: number;
  itemId?: number;
  lotId?: number;
  /** LOT 번호 정확 일치 — 입하 LOT 번호가 없는 생산 LOT 을 번호로 찾는다(사용자 승인 2026-12-26). */
  lotNo?: string;
  locationId?: number;
  /** 고른 위치와 그 하위 위치 전부(`scopeLocationId`). */
  locationIds?: bigint[];
  /** 자재 관리 LOT 의 입하 LOT(피처 005 FR-035) — id 정확·번호 일치. */
  inboundLotId?: number;
  inboundLotNo?: string;
  qualityStatusCode?: string;
  inventoryStatusCode?: string;
  ownershipTypeCode?: string;
  mesCategoryCode?: string;
  includeZero?: boolean;
  heldOnly?: boolean;
  /** 묶은 줄의 보류 수량이 있는 줄만. */
  blockedOnly?: boolean;
  /** 품목 유형(여럿) — 자재 · 제품 재고 관리의 범위(omf-all-around#375). LOT 유무와 관계없이 품목 마스터로 가른다. */
  itemTypeCode?: string[];
  /** 처리가 남은 처분 판정이 있는 LOT 의 줄만(「처리 대기만」). */
  actionPendingOnly?: boolean;
  /** 완제품의 자재(`finishedItemId`) — 자재별 재고 목록의 줄과 같은 품목으로 좁힌다. */
  itemIds?: bigint[];
  /** 품목코드 · 품목명 · 규격 부분 일치. */
  q?: string;
  /** 유효기한 축 — 이 둘은 「판정 불가」 계수와 짝이라 따로 둔다. */
  expiryDateTo?: string;
  expiryWithinDays?: number;
  /** 줄의 최근 입출고 기간 — `timezone` 의 현지 날짜이고 양 끝을 포함한다. */
  moved?: { from?: string; to?: string; timezone: string };
  /** 임박 판정의 기준일. 공장 로컬 오늘이다. */
  today: string;
}

export interface BuiltQuery {
  sql: string;
  params: unknown[];
}

/** 조건을 모으며 파라미터 번호를 붙인다 — 값이 SQL 문자열에 섞이지 않는다. */
export class Conditions {
  readonly params: unknown[] = [];
  private readonly parts: string[] = [];

  add(template: (placeholder: string) => string, value: unknown): void {
    this.params.push(value);
    this.parts.push(template(`$${this.params.length}`));
  }

  raw(part: string): void {
    this.parts.push(part);
  }

  get where(): string {
    return this.parts.length === 0 ? 'TRUE' : this.parts.join('\n   AND ');
  }
}

/**
 * 잔액 행을 읽는 `FROM` 절 — 잔액 · LOT · 풀리지 않은 보류만. 품목 · 창고 · 위치 마스터는 묶은 «뒤»에 붙인다
 * (`balanceRowsQuery`). 세 칸 모두 NOT NULL 외래키라 어디서 붙여도 줄이 빠지지 않는다.
 *
 * ⚠ `lot` 은 LEFT JOIN 이다 — LOT 관리하지 않는 품목의 잔액에는 LOT 이 없다.
 * ⚠ 보류는 LOT 마다 한 번만 찾는다 — 행마다 찾으면 잔액 103만 줄에 103만 번이다(성능 #1395 3단계).
 */
const LOT_JOIN = 'LEFT JOIN trace.lot l ON l.lot_id = b.lot_id';
const FROM = `
    FROM inventory.inventory_balance b
    ${LOT_JOIN}
    LEFT JOIN (
      SELECT DISTINCT h.lot_id, 1 AS held FROM trace.lot_hold h WHERE h.released_at IS NULL
    ) hh ON hh.lot_id = b.lot_id`;

/**
 * `FROM` 과 같은 줄이되 LOT 은 판정(`l.status_code`)만 준다 — 정상이 아닌 LOT 만 담은 색인(`ix_lot_not_normal`)을 붙이고 없으면 정상으로 본다.
 * 공장 전체를 더할 때 판정 하나를 보려고 LOT 표를 다 읽지 않는다. ⛔ 조건이 색인과 글자까지 같아야 색인을 탄다.
 */
const FROM_JUDGED = FROM.replace(LOT_JOIN, `
    LEFT JOIN (SELECT lot_id, status_code FROM trace.lot WHERE status_code <> '${LOT_NORMAL}') odd ON odd.lot_id = b.lot_id
    CROSS JOIN LATERAL (SELECT coalesce(odd.status_code, '${LOT_NORMAL}') AS status_code) l`);

/**
 * `FROM` 과 같은 줄이되 LOT 을 잔액 줄마다 번호로 찾는다(`OFFSET 0` 이 합치기를 막는다). 재고가 있는 줄만 볼 때 쓴다 —
 * 그냥 붙이면 DB 가 지금까지 만든 LOT 을 모두 읽는 길을 골라, 재고가 그대로여도 날마다 느려진다.
 */
const FROM_STOCKED = FROM.replace(LOT_JOIN, 'LEFT JOIN LATERAL (SELECT * FROM trace.lot x WHERE x.lot_id = b.lot_id OFFSET 0) l ON true');
/** 0 줄까지 보면 줄이 LOT 수만큼이라 한꺼번에 붙이는 편이 낫고, LOT 번호로 찾을 때는 LOT 을 먼저 짚어야 한다. */
const fromOf = (filters: BalanceFilters): string => (filters.includeZero === true || filters.lotNo !== undefined ? FROM : FROM_STOCKED);

/**
 * 집을 수 있는 잔액 행인가 — 출고 할당의 `PICKABLE_BALANCE`(정상 품질 · 가용 상태 · 풀리지 않은 LOT 보류 없음)와
 * **같은 기준**이다(omf-all-around#285). `hh` 는 `FROM` 의 보류 조인이다.
 *
 * ⛔ 예전에는 가용을 `보유 − 예약 − 피킹 − blocked_qty` 로만 셌는데 `blocked_qty` 를 쓰는 경로가 없어(보류는
 * `lot_hold` 가 정본) 불량 · 보류 재고가 그대로 「가용」으로, 「보류」는 늘 0 으로 나갔다.
 * LOT 이 있는 행은 LOT 판정이 정한다 — 검사 대기로 입고된 행도 PQC 합격이면 가용이다(omf-all-around#302).
 */
const JUDGED = LOT_JUDGED_QUALITIES.map((code) => `'${code}'`).join(', ');
const QUALITY_OK = `(CASE WHEN b.lot_id IS NULL THEN b.quality_status_code = '${QUALITY_NORMAL}'
  ELSE l.status_code = '${LOT_NORMAL}' AND b.quality_status_code IN (${JUDGED}) END)`;
/**
 * 화면에 싣고 거르는 품질 — LOT 판정을 따르는 행(정상·검사 대기)은 LOT 판정을, 나머지는 행 값을 낸다(omf-all-around#302).
 * 검사 대기로 입고된 재고가 합격 뒤에도 「검사 대기」로 보이면 가용 수량과 어긋난다. 원장 차원은 그대로다 — 전기는 행을 직접 읽는다.
 */
const JUDGED_QUALITY = `(CASE WHEN b.lot_id IS NOT NULL AND b.quality_status_code IN (${JUDGED}) THEN l.status_code
  ELSE b.quality_status_code END)`;
const INVENTORY_IN_TRANSIT = 'IN_TRANSIT';
const PICKABLE_ROW = `(${QUALITY_OK} AND b.inventory_status_code = '${INVENTORY_AVAILABLE}' AND hh.held IS NULL)`;
const INVENTORY_ON_HOLD = 'ON_HOLD';
/**
 * 화면에 싣고 거르는 재고 상태 — 불량이 「가용」으로 보이지 않게 한다(사용자 요청 2026-12-26). 기준은 가용 · 보류 «수량»과
 * 같아서, 원장에는 「가용」이지만 집을 수 없는 행(불량 · 검사 대기 · LOT 보류)은 모두 「보류」다. 원장 차원은 그대로다 — 전기는 행을 직접 읽는다.
 */
const SHOWN_INVENTORY = `(CASE WHEN b.inventory_status_code = '${INVENTORY_AVAILABLE}' AND NOT ${PICKABLE_ROW} THEN '${INVENTORY_ON_HOLD}'
  ELSE b.inventory_status_code END)`;
/** 운송중 · 차단은 행 값 그대로라 행 값으로 거른다 — LOT 을 붙이기 전에 줄이 줄어든다. */
const inventoryFilterColumn = (code: string): string =>
  code === INVENTORY_AVAILABLE || code === INVENTORY_ON_HOLD ? SHOWN_INVENTORY : 'b.inventory_status_code';

/** 예약 · 피킹 · 묶음을 뺀 나머지 — 집을 수 있는 행이면 가용, 아니면 보류로 간다. */
const FREE_QTY = '(b.on_hand_qty - b.reserved_qty - b.picked_qty - b.blocked_qty)';

/**
 * 가용 · 보류 합. 집을 수 없는 행(불량 · 보류 상태 · LOT 보류)의 나머지는 가용에서 빼 보류로 옮긴다 —
 * `보유 = 예약 + 피킹 + 보류 + 실재고 부족 + 가용` 이 그대로 선다. 나머지가 음수(보유 음수)면 옮기지 않는다.
 */
/**
 * 이동 중(IN_TRANSIT) 행은 받을 창고에 세워져 있어도 그 창고 재고가 아니다(사용자 결정 2026-12-20) — 보유 · 예약 · 피킹 ·
 * 보류 · 가용 어디에도 넣지 않고 이동 중으로만 센다. 그래야 `보유 = 예약 + 피킹 + 보류 + 실재고 부족 + 가용` 이 그대로 선다.
 */
const STOCKED = `FILTER (WHERE b.inventory_status_code <> '${INVENTORY_IN_TRANSIT}')`;
const ON_HAND_SUM = `coalesce(sum(b.on_hand_qty) ${STOCKED}, 0)`;
const IN_TRANSIT_SUM = `coalesce(sum(b.on_hand_qty) FILTER (WHERE b.inventory_status_code = '${INVENTORY_IN_TRANSIT}'), 0)`;
const AVAILABLE_SUM = `coalesce(sum(CASE WHEN ${PICKABLE_ROW} THEN ${FREE_QTY} ELSE least(${FREE_QTY}, 0) END) ${STOCKED}, 0)`;
const BLOCKED = `sum(CASE WHEN ${PICKABLE_ROW} THEN 0 ELSE greatest(${FREE_QTY}, 0) END) ${STOCKED}`;
const BLOCKED_SUM = `coalesce(${BLOCKED}, 0)`;
/** 「실재고 부족」으로 묶은 수량 — 칸 `blocked_qty` 를 쓰는 것은 이 기록뿐이라 보류(LOT 상태)와 따로 센다(사용자 승인 2027-01-01). */
const SHORTAGE_SUM = `coalesce(sum(b.blocked_qty) ${STOCKED}, 0)`;

/** 품목 마스터 조건 — `FROM` 에 품목이 없어 품목 id 로 거른다. 품목은 어느 묶음에서도 키라 줄 단위와 결과가 같다. */
function itemWhere(condition: string): string {
  return `b.item_id IN (SELECT i.item_id FROM mdm.item i WHERE ${condition})`;
}

/** 품목 마스터 조건(`i` 는 품목) — 잔액 줄에는 품목 id 로 감싸 걸고(`itemWhere`), 재고 없는 줄의 품목에는 그대로 건다. */
function addItemConditions(c: Conditions, filters: BalanceFilters, wrap: (condition: string) => string): void {
  if (filters.mesCategoryCode !== undefined) c.add((p) => wrap(`i.mes_category_code = ${p}`), filters.mesCategoryCode);
  if (filters.itemTypeCode !== undefined) c.add((p) => wrap(`i.item_type_code = ANY(${p}::text[])`), filters.itemTypeCode);
  if (filters.q !== undefined) {
    const pattern = `%${filters.q.replace(/[\\%_]/g, '\\$&')}%`;
    c.add((p) => wrap(`(i.item_code ILIKE ${p} OR i.item_name ILIKE ${p} OR i.erp_spec ILIKE ${p})`), pattern);
  }
}

/** 재고 없는 줄(includeUnstocked)의 품목에 거는 조건 — 잔액 줄로 나온 품목은 빼고, 품목 조건은 잔액 줄과 같이 건다. */
export function unstockedItemConditions(c: Conditions, filters: BalanceFilters, shownItemIds: number[]): void {
  c.add((p) => `NOT (i.item_id = ANY(${p}::bigint[]))`, shownItemIds);
  if (filters.itemId !== undefined) c.add((p) => `i.item_id = ${p}::bigint`, filters.itemId);
  addItemConditions(c, filters, (condition) => condition);
}

/** 재고에 거는 조건이 있는가 — 재고 없는 줄은 LOT 도 품질도 없어 어느 것에도 맞지 않는다. */
export function hasStockCondition(filters: BalanceFilters): boolean {
  const values = [filters.lotId, filters.lotNo, filters.locationId, filters.locationIds, filters.inboundLotId, filters.inboundLotNo, filters.qualityStatusCode,
    filters.inventoryStatusCode, filters.ownershipTypeCode, filters.expiryDateTo, filters.expiryWithinDays, filters.moved];
  return values.some((value) => value !== undefined)
    || filters.heldOnly === true || filters.blockedOnly === true || filters.actionPendingOnly === true;
}

function conditionsOf(groupBy: GroupBy, filters: BalanceFilters, withExpiry: boolean): Conditions {
  const c = new Conditions();
  if (filters.plantId !== undefined) c.add((p) => `b.plant_id = ${p}::bigint`, filters.plantId);
  if (filters.warehouseId !== undefined) c.add((p) => `b.warehouse_id = ${p}::bigint`, filters.warehouseId);
  if (filters.itemId !== undefined) c.add((p) => `b.item_id = ${p}::bigint`, filters.itemId);
  if (filters.itemIds !== undefined) c.add((p) => `b.item_id = ANY(${p}::bigint[])`, filters.itemIds);
  if (filters.lotId !== undefined) c.add((p) => `b.lot_id = ${p}::bigint`, filters.lotId);
  if (filters.lotNo !== undefined) c.add((p) => `l.lot_no = ${p}`, filters.lotNo);
  if (filters.locationId !== undefined) c.add((p) => `b.location_id = ${p}::bigint`, filters.locationId);
  if (filters.locationIds !== undefined) c.add((p) => `b.location_id = ANY(${p}::bigint[])`, filters.locationIds);
  if (filters.inboundLotId !== undefined) c.add((p) => `b.lot_id IN (${inboundLotFamilySql('ID', p)})`, filters.inboundLotId);
  if (filters.inboundLotNo !== undefined) c.add((p) => `b.lot_id IN (${inboundLotFamilySql('NO', p)})`, filters.inboundLotNo);
  if (filters.qualityStatusCode !== undefined) c.add((p) => `${JUDGED_QUALITY} = ${p}`, filters.qualityStatusCode);
  if (filters.inventoryStatusCode !== undefined) {
    const column = inventoryFilterColumn(filters.inventoryStatusCode);
    c.add((p) => `${column} = ${p}`, filters.inventoryStatusCode);
  }
  if (filters.ownershipTypeCode !== undefined) c.add((p) => `b.ownership_type_code = ${p}`, filters.ownershipTypeCode);
  addItemConditions(c, filters, itemWhere);
  // 「잔액이 0 인 줄도 내릴지」 — 기본은 감춘다(계약).
  if (filters.heldOnly === true) c.raw('hh.held IS NOT NULL');
  if (filters.actionPendingOnly === true) c.raw(lotActionPendingSql('b.lot_id'));
  if (filters.includeZero !== true) c.raw('b.on_hand_qty <> 0');

  // ⚠ 유효기한 축은 유효기한이 «있는» LOT 만 판정할 수 있다. 없는 LOT 은 여기서 빠지고
  // 응답이 그 수를 따로 센다(공유계약 L-8) — 「판정 불가」를 「정상」으로 보이지 않게 한다.
  if (withExpiry) {
    if (filters.expiryDateTo !== undefined) c.add((p) => `l.expiry_date <= ${p}::date`, filters.expiryDateTo);
    if (filters.expiryWithinDays !== undefined) {
      c.params.push(filters.today, filters.expiryWithinDays);
      c.raw(
        `l.expiry_date IS NOT NULL AND l.expiry_date <= ($${c.params.length - 1}::date + ($${c.params.length}::int * INTERVAL '1 day'))`,
      );
    }
  }
  addGroupedConditions(c, groupBy, filters);
  return c;
}

/**
 * 최근 입출고 기간 · 보류만 — 잔액 행이 아니라 «묶은 줄»의 값(응답 `lastTransactionAt` · `blockedQty`)으로 거른다. 행으로 거르면 줄의 수량이 줄어든다.
 * 다른 조건이 다 걸린 뒤에 부른다 — 줄에 보이는 값과 같은 행들로 센다. 묶는 키에 NULL 이 있어(소유 거래처 · LOT) 잔액 id 로 고른다.
 */
function addGroupedConditions(c: Conditions, groupBy: GroupBy, filters: BalanceFilters): void {
  const { moved, blockedOnly } = filters;
  const where = c.where;
  const values: string[] = [];
  const kept: string[] = [];
  if (blockedOnly === true) {
    values.push(`${BLOCKED} OVER grouped AS blocked_qty`);
    kept.push('m.blocked_qty > 0');
  }
  if (moved !== undefined) {
    c.params.push(moved.timezone, moved.from ?? null, moved.to ?? null);
    const at = c.params.length;
    const day = `(m.moved_at AT TIME ZONE $${at - 2}::text)::date`;
    values.push('max(b.last_transaction_at) OVER grouped AS moved_at');
    kept.push(`${day} >= coalesce($${at - 1}::date, '-infinity') AND ${day} <= coalesce($${at}::date, 'infinity')`);
  }
  if (kept.length === 0) return;
  c.raw(`b.inventory_balance_id IN (
     SELECT m.inventory_balance_id FROM (
       SELECT b.inventory_balance_id, ${values.join(', ')}
         ${fromOf(filters)}
        WHERE ${where}
       WINDOW grouped AS (PARTITION BY ${GROUP_KEYS[groupBy].join(', ')})
     ) m WHERE ${kept.join(' AND ')})`);
}

/** 행 값이 아니라 판정을 따라 내는 칸. */
const SHOWN: Partial<Record<(typeof FOLDABLE)[number], string>> = {
  quality_status_code: JUDGED_QUALITY,
  inventory_status_code: SHOWN_INVENTORY,
};

/**
 * 접힌 축 — 줄 안에서 NULL 아닌 값이 하나뿐일 때만 싣는다. `count(DISTINCT x) = 1` 과 같은 뜻을 `min = max` 로
 * 판정한다(중복 세기는 줄마다 정렬을 부른다). 글자 칸(품질)도 같다 — 정렬 규칙이 결정적(libc)이라 같은 값만 같다고 본다.
 * 마스터를 붙이는 열쇠라 안쪽에서는 원래 형으로 두고, 바깥에서 예전처럼 글자로 낸다.
 */
function foldedInner(groupBy: GroupBy): string[] {
  const keys = new Set(GROUP_KEYS[groupBy]);
  return FOLDABLE.filter((column) => !keys.has(`b.${column}`)).map((column) => {
    const value = SHOWN[column] ?? `b.${column}`;
    return `CASE WHEN min(${value}) = max(${value}) THEN min(${value}) END AS ${column}`;
  });
}

function foldedOuter(groupBy: GroupBy): string {
  const keys = new Set(GROUP_KEYS[groupBy]);
  return FOLDABLE.map((column) => (keys.has(`b.${column}`) ? `g.${column}` : `g.${column}::text AS ${column}`)).join(
    ',\n           ',
  );
}

/**
 * LOT 으로 묶은 줄만 싣는다 — LOT 이 키라 줄마다 입하 LOT 이 하나다(계약: 다른 묶음 방식에는 칸 없음).
 * 그 LOT 의 두 칸을 안쪽에서 들고 나와 바깥에서 입하 LOT 을 찾는다 — LOT 표를 두 번 읽지 않는다.
 */
const INBOUND_LOT_INNER = `
               min(l.inbound_lot_id) AS inbound_lot_id,
               min(l.parent_lot_id) AS parent_lot_id,`;
const INBOUND_LOT_OUTER = `
           il.inbound_lot_id,
           il.inbound_lot_no,`;
const INBOUND_LOT_JOIN = `
      -- 분할 LOT 은 입하 LOT 칸이 비어 있다 — 조상의 입하 LOT 을 보인다(피처 008).
      LEFT JOIN trace.inbound_lot il ON il.inbound_lot_id = ${inboundLotOfSql('g')}`;

/** 잔액 · LOT · 보류로 먼저 묶은 줄. */
function groupedRows(groupBy: GroupBy, filters: BalanceFilters, where: string): string {
  const keys = GROUP_KEYS[groupBy];
  return `
        SELECT ${[...keys, ...foldedInner(groupBy)].join(',\n               ')},
               CASE WHEN min(b.lot_id) = max(b.lot_id) THEN min(l.lot_no) END AS lot_no,
               CASE WHEN min(b.lot_id) = max(b.lot_id) THEN min(l.created_at) END AS lot_created_at,${groupBy === 'LOT' ? INBOUND_LOT_INNER : ''}
               CASE WHEN count(*) = 1 THEN min(b.inventory_balance_id) END AS inventory_balance_id,
               min(b.uom_id) AS uom_id,
               ${ON_HAND_SUM} AS on_hand_qty,
               coalesce(sum(b.reserved_qty) ${STOCKED}, 0) AS reserved_qty,
               coalesce(sum(b.picked_qty) ${STOCKED}, 0) AS picked_qty,
               ${BLOCKED_SUM} AS blocked_qty, ${SHORTAGE_SUM} AS shortage_qty,
               ${AVAILABLE_SUM} AS available_qty,
               ${IN_TRANSIT_SUM} AS in_transit_qty,
               max(b.last_transaction_at) AS last_transaction_at,
               min(l.expiry_date) AS earliest_expiry_date,
               max(l.manufactured_at) AS manufactured_at,
               count(DISTINCT b.lot_id) FILTER (WHERE hh.held IS NOT NULL)::int AS held_lot_count
          ${fromOf(filters)}
         WHERE ${where}
         GROUP BY ${keys.join(', ')}`;
}

/** 묶은 줄(`g`)에 마스터를 붙인다. 품목은 언제나 키이고, 창고 · 위치는 줄 안에서 하나일 때만 이름을 싣던 칸이라 접힌 id 로 붙이면 같은 값이 나온다. */
function withMasters(groupBy: GroupBy, rows: string): string {
  const byLot = groupBy === 'LOT';
  return `
    SELECT ${GROUP_KEYS[groupBy].map((key) => key.replace('b.', 'g.')).join(', ')},
           ${foldedOuter(groupBy)},
           i.item_code,
           i.item_name,
           i.erp_spec,
           g.lot_no,
           g.lot_created_at,${byLot ? INBOUND_LOT_OUTER : ''}
           w.warehouse_name,
           loc.location_code,
           loc.location_name,
           loc.alias_name AS location_alias_name,
           g.inventory_balance_id, g.uom_id, g.on_hand_qty, g.reserved_qty, g.picked_qty, g.blocked_qty, g.shortage_qty, g.available_qty,
           g.in_transit_qty,
           g.last_transaction_at, g.earliest_expiry_date, g.manufactured_at, g.held_lot_count
      FROM (${rows}
      ) g
      JOIN mdm.item i ON i.item_id = g.item_id
      LEFT JOIN mdm.warehouse w ON w.warehouse_id = g.warehouse_id
      LEFT JOIN mdm.location loc ON loc.location_id = g.location_id${byLot ? INBOUND_LOT_JOIN : ''}`;
}

export function balanceRowsQuery(groupBy: GroupBy, filters: BalanceFilters): BuiltQuery {
  const c = conditionsOf(groupBy, filters, true);
  return { sql: withMasters(groupBy, groupedRows(groupBy, filters, c.where)), params: c.params };
}

/** 화면이 견주던 글자 순서(`localeCompare`)와 같은 정렬 규칙 — DB 기본(libc)은 기호의 순서가 다르다. */
const TEXT = 'COLLATE "und-x-icu"';
/** 서버의 시각은 밀리초까지다 — 그 아래만 다른 두 줄은 같은 시각으로 본다. */
const instant = (column: string): string => `date_trunc('milliseconds', ${column})`;

const SORT_SQL: Record<BalanceSortField, string> = {
  itemCode: `i.item_code ${TEXT}`,
  lotNo: `g.lot_no ${TEXT}`,
  locationCode: `loc.location_code ${TEXT}`,
  onHandQty: 'g.on_hand_qty',
  availableQty: 'g.available_qty',
  earliestExpiryDate: 'g.earliest_expiry_date',
  manufacturedAt: instant('g.manufactured_at'),
  lotCreatedAt: instant('g.lot_created_at'),
  lastTransactionAt: instant('g.last_transaction_at'),
};

/** ⛔ `inventory-balance.service.ts` 의 `sorter` 와 같은 순서다 — 재고 없는 줄을 섞는 조회는 아직 그쪽이 정렬한다. */
function orderSql(sort: BalanceSort | undefined): string {
  return [
    ...(sort === undefined ? [] : [`${SORT_SQL[sort.field]} ${sort.descending ? 'DESC' : 'ASC'} NULLS LAST`]),
    `i.item_code ${TEXT}`, `coalesce(g.lot_no, '') ${TEXT}`, `coalesce(loc.location_code, '') ${TEXT}`,
    'g.item_id', 'g.ownership_type_code COLLATE "C"', 'g.owner_partner_id', 'g.lot_id', 'g.warehouse_id', 'g.location_id',
  ].join(', ');
}

/**
 * 한 쪽만 — 정렬하고 자른 «뒤»에 이름을 붙인다. 줄마다 전체 줄 수(`total`)를 싣고, 그 쪽에 줄이 없으면 `item_id` 가 빈 한 줄이다.
 */
export function balancePageQuery(
  groupBy: GroupBy, filters: BalanceFilters, sort: BalanceSort | undefined, page: { skip: number; take: number },
): BuiltQuery {
  const c = conditionsOf(groupBy, filters, true);
  c.params.push(page.take, page.skip);
  const order = orderSql(sort);
  const shown = `
        SELECT g.*
          FROM grouped g JOIN mdm.item i ON i.item_id = g.item_id LEFT JOIN mdm.location loc ON loc.location_id = g.location_id
         ORDER BY ${order} LIMIT $${c.params.length - 1}::int OFFSET $${c.params.length}::bigint`;
  // 순번은 자른 줄에만 매긴다 — 모든 줄에 매기면 몇 줄을 보이든 전부 정렬한다.
  const sql = `
    WITH grouped AS MATERIALIZED (${groupedRows(groupBy, filters, c.where)})
    SELECT t.total, r.* FROM (SELECT count(*)::int AS total FROM grouped) t
      LEFT JOIN (${withMasters(groupBy, shown).replace('SELECT ', `SELECT row_number() OVER (ORDER BY ${order}) AS row_no, `)}) r ON true
     ORDER BY r.row_no`;
  return { sql, params: c.params };
}

/**
 * 요약과 「판정 불가」 계수. ⚠ 유효기한 필터를 **빼고** 센다 — 「임박 판정을 할 수 없는
 * LOT 이 몇인가」가 그 계수의 뜻이라, 임박 필터로 걸러낸 뒤 세면 언제나 0 이 된다.
 */
export function balanceSummaryQuery(groupBy: GroupBy, filters: BalanceFilters): BuiltQuery {
  const c = conditionsOf(groupBy, filters, false);
  const sql = `
    SELECT count(DISTINCT b.item_id)::int AS item_count,
           count(DISTINCT b.lot_id)::int AS lot_count,
           ${ON_HAND_SUM} AS on_hand_qty,
           ${AVAILABLE_SUM} AS available_qty,
           ${BLOCKED_SUM} AS blocked_qty, ${SHORTAGE_SUM} AS shortage_qty,
           ${IN_TRANSIT_SUM} AS in_transit_qty,
           count(DISTINCT CASE WHEN b.lot_id IS NOT NULL AND l.expiry_date IS NULL THEN b.lot_id END)::int
             AS expiry_unknown_count
      ${fromOf(filters)}
     WHERE ${c.where}`;
  return { sql, params: c.params };
}

/**
 * 잔액 줄이 있는 (창고, 품목) — 다 쓴 LOT 의 0 줄까지 본다. 잔액 줄은 수백만인데 답은 수백 쌍이라, 표를 훑어 묶지 않고
 * `ix_inventory_balance_recent` 에서 다음 품목으로 건너뛰며 한 줄씩만 짚는다(PostgreSQL 은 DISTINCT 를 이렇게 풀지 못한다).
 */
export function balancePairsSql(warehouseWhere: string): string {
  return `
    WITH RECURSIVE pair AS (
      SELECT w.warehouse_id, (SELECT min(b.item_id) FROM inventory.inventory_balance b WHERE b.warehouse_id = w.warehouse_id) AS item_id
        FROM mdm.warehouse w WHERE ${warehouseWhere}
      UNION ALL
      SELECT p.warehouse_id, (SELECT min(b.item_id) FROM inventory.inventory_balance b WHERE b.warehouse_id = p.warehouse_id AND b.item_id > p.item_id)
        FROM pair p WHERE p.item_id IS NOT NULL
    )
    SELECT warehouse_id, item_id FROM pair WHERE item_id IS NOT NULL`;
}

/**
 * 품목마다 한 줄 — 자재별 재고 목록(`GET /inventory/material-stocks`)이 가용·보류를 잔액 조회와 «같은 식»으로 세게 한다.
 * 소유 구분까지 합친다: 자재의 필요량과 견주는 수량이라 누구 물건인지 가르지 않는다.
 */
export function itemStockQuery(scope: { plantId: bigint; warehouseId?: number }): BuiltQuery {
  const c = new Conditions();
  c.add((p) => `b.plant_id = ${p}::bigint`, scope.plantId);
  if (scope.warehouseId !== undefined) c.add((p) => `b.warehouse_id = ${p}::bigint`, scope.warehouseId);
  const pairs = balancePairsSql(c.where.replaceAll('b.', 'w.'));
  // 다 쓴 LOT 의 0 줄(1년 치의 96.6%)은 수량을 더하기 전에 뺀다. 최근 입출고 시각은 0 줄도 보고, 0 줄만 있는 품목도 0 으로 남는다.
  const sql = `
    SELECT t.item_id, coalesce(q.on_hand_qty, 0) AS on_hand_qty, coalesce(q.reserved_qty, 0) AS reserved_qty,
           coalesce(q.picked_qty, 0) AS picked_qty, coalesce(q.blocked_qty, 0) AS blocked_qty, coalesce(q.shortage_qty, 0) AS shortage_qty,
           coalesce(q.available_qty, 0) AS available_qty, coalesce(q.in_transit_qty, 0) AS in_transit_qty, t.last_transaction_at
      FROM (SELECT p.item_id, max((SELECT max(b.last_transaction_at) FROM inventory.inventory_balance b
                                    WHERE b.warehouse_id = p.warehouse_id AND b.item_id = p.item_id)) AS last_transaction_at
              FROM (${pairs}) p GROUP BY p.item_id) t
      LEFT JOIN (
        SELECT b.item_id,
               ${ON_HAND_SUM} AS on_hand_qty,
               coalesce(sum(b.reserved_qty) ${STOCKED}, 0) AS reserved_qty,
               coalesce(sum(b.picked_qty) ${STOCKED}, 0) AS picked_qty,
               ${BLOCKED_SUM} AS blocked_qty, ${SHORTAGE_SUM} AS shortage_qty,
               ${AVAILABLE_SUM} AS available_qty,
               ${IN_TRANSIT_SUM} AS in_transit_qty
          ${FROM_JUDGED}
         WHERE ${c.where} AND ${HAS_QTY_SQL}
         GROUP BY b.item_id
      ) q ON q.item_id = t.item_id`;
  return { sql, params: c.params };
}

/**
 * 공장·창고·위치·품목·LOT·입하 LOT 중 하나는 있어야 한다. 위치·입하 LOT 도 좁은 재고 범위다.
 * 공장은 관리웹의 창고 「전체」 조회다(client#2586 · 사용자 결정 2026-12-22).
 */
export function assertScoped(
  filters: Pick<BalanceFilters, 'plantId' | 'warehouseId' | 'locationId' | 'locationIds' | 'itemId' | 'lotId' | 'inboundLotId' | 'inboundLotNo'>,
): void {
  const scopes = [filters.plantId, filters.warehouseId, filters.locationId, filters.locationIds, filters.itemId, filters.lotId, filters.inboundLotId, filters.inboundLotNo];
  if (scopes.some((scope) => scope !== undefined)) return;
  const errors: ErrorItem[] = ['warehouseId', 'itemId', 'lotId'].map((field) => ({
    scope: 'field',
    field,
    code: ERROR_CODE.REQUIRED,
    message: '공장·창고·품목·LOT·입하 LOT 중 적어도 하나로 좁혀야 합니다.',
  }));
  throw new ContractException(HttpStatus.BAD_REQUEST, errors);
}
