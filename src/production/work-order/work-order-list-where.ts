import { Prisma } from '@prisma/client';

import { ERROR_CODE, field, one } from '../../common/errors';
import { WORK_HISTORY_ACTIVE_STATUSES } from '../terminal-access/terminal-work-history-scope';
import type { AutoFinalizeReasonCode } from './auto-finalize-attempt';
import type { AutoFinalizeStateCode } from './auto-finalize-status';
import { itemMatchWhere } from './work-order-bom-items';

/** 질의 23건 중 20건 → Prisma where(순수 함수). `releasable`ⓒ 는 DB 호출이 필요해 서비스가 좁힌다(§7-5). */
export interface WorkOrderListQuery {
  /** W/O 의 공장 — `workOrderPlantWhere`(사용자 결정 2026-12-18). */
  plantId?: number;
  /** 화면이 고른 W/O 들을 한 번에(사용자 결정 2026-12-26). */
  workOrderIds?: number[];
  productionOrderId?: number;
  productionPlanId?: number;
  statusCode?: string;
  released?: boolean;
  held?: boolean;
  open?: boolean;
  releasable?: boolean;
  poMismatch?: boolean;
  successorOfWorkOrderId?: number;
  processId?: number;
  productionLineId?: number;
  plannedEquipmentId?: number;
  includeUnplannedEquipment?: boolean;
  plannedMoldId?: number;
  plannedShiftId?: number;
  itemQ?: string;
  /** 이 품목만 — `itemQ` 는 코드가 비슷한 품목도 낸다. */
  itemId?: number;
  /** `itemQ` 품목의 BOM 하위 품목 W/O 도 낸다 — 하위 품목은 `workOrderListWhere` 가 DB 로 모아 넘긴다(#1252). */
  includeBomChildren?: boolean;
  workOrderTypeCode?: string;
  /** 이 유형을 뺀다 — 「전체 작업지시」가 긴급을 빼고 묻는다(omf-all-around#330). */
  excludeWorkOrderTypeCode?: string;
  plannedStartFrom?: string;
  plannedStartTo?: string;
  updatedSince?: string;
  q?: string;
  sort?: string;
  withProgress?: boolean;
  page?: number;
  size?: number;
  withPreIssuedLots?: boolean;
  withSummary?: boolean;
  withValidation?: boolean;
  /** 최종 마감 여부(피처 017 FR-010) — `statusCode=CLOSED&finalized=false` 가 「최종 마감 전」 보기다. */
  finalized?: boolean;
  /** POP 반납 처리(P-02-16)의 W/O 고르기(피처 020 계약 §7) — 「반납 가능」 단말이면 공정 매핑으로 좁히지 않는다(`workOrderListWhere`). */
  fieldReturn?: boolean;
  /** 최종 마감 대기 · 소모 불일치(피처 020 FR-018) — 계산값이라 서비스가 후보를 좁힌 뒤 대조로 거른다. */
  consumptionMismatch?: boolean;
  /** 자동 최종 마감 상태·이유 거르기와 합계(사용자 결정 2026-12-22) — 계산값이라 `autoFinalizeScope` 가 거른다. */
  autoFinalizeStateCode?: AutoFinalizeStateCode;
  autoFinalizeReasonCode?: AutoFinalizeReasonCode;
  withAutoFinalizeSummary?: boolean;
  /** 마감 3분류 판정 — 저장 칸이 없는 계산값이라 서비스가 DB 로 좁힌다(장부 P-108). */
  completionJudgmentCode?: 'UNDER' | 'NORMAL' | 'OVER';
  /** POP 「작업 이력」(P-02-17 · 사용자 결정 2026-12-09) — `closedFrom`·`closedTo` 안에 마감된 W/O 와 지금 진행·중단 중인 W/O. */
  workHistory?: boolean;
  closedFrom?: string;
  closedTo?: string;
}

/** 「작업 이력」의 정렬 — 진행 중(마감 시각 없음)이 먼저, 그다음 마감 최신순. 쪽이 흔들리지 않게 PK 로 닫는다. */
export const WORK_HISTORY_ORDER_BY: Prisma.work_orderOrderByWithRelationInput[] = [
  { closed_at: { sort: 'desc', nulls: 'first' } },
  { work_order_id: 'desc' },
];

const WORK_HISTORY_MAX_MS = 92 * 86_400_000;

/**
 * 「작업 이력」 — 기간 안에 마감된 W/O 와 지금 진행·중단 중인 W/O(기간과 무관)를 한 조건으로 낸다. 화면이 두 조회를 합치면
 * 쪽·총 건수가 맞지 않아서다. 끝난 W/O 는 쌓이기만 하므로 기간(92일 이하)이 꼭 있어야 한다.
 */
function workHistoryWhere(query: WorkOrderListQuery): Prisma.work_orderWhereInput {
  if (query.workHistory !== true) {
    const stray = query.closedFrom !== undefined ? 'closedFrom' : query.closedTo !== undefined ? 'closedTo' : undefined;
    if (stray !== undefined) throw one(field(stray, ERROR_CODE.INVALID, '마감 기간은 workHistory=true 와 함께 씁니다.'));
    return {};
  }
  if (query.sort !== undefined) throw one(field('sort', ERROR_CODE.INVALID, '작업 이력은 정렬이 정해져 있습니다 — sort 를 빼세요.'));
  for (const name of ['closedFrom', 'closedTo'] as const) {
    if (query[name] === undefined) throw one(field(name, ERROR_CODE.REQUIRED, '작업 이력은 마감 기간이 필요합니다 — closedFrom 과 closedTo 를 함께 주세요.'));
  }
  const from = new Date(query.closedFrom as string);
  const to = new Date(query.closedTo as string);
  if (!(to.getTime() > from.getTime()) || to.getTime() - from.getTime() > WORK_HISTORY_MAX_MS) {
    throw one(field('closedTo', ERROR_CODE.RANGE, '마감 기간은 시작보다 뒤여야 하고 92일을 넘을 수 없습니다.'));
  }
  return {
    released_at: { not: null },
    OR: [
      { status_code: 'CLOSED', closed_at: { gte: from, lt: to } },
      { status_code: { in: [...WORK_HISTORY_ACTIVE_STATUSES] }, closed_at: null },
    ],
  };
}

/** `releasable` ⓐⓑ+유형 — ⓒ(4M 점검 BLOCK 0)만 DB 호출이 필요해 서비스가 후보를 좁힌다. */
export const RELEASABLE_ELIGIBLE_WHERE: Prisma.work_orderWhereInput = {
  released_at: null,
  work_order_resource_assignment: { some: {} },
  // 후보 집합에서 뺀다 — 따라서 `true` 에는 안 나오고 `false` 여집합에는 들어온다.
  work_order_type_code: { not: 'EMERGENCY' },
};

/** `open` — 취소는 시각 칸이 없어 상태로 보탠다(§1-2 ⓐ #6). false 는 이 조건 전체의 부정이다. */
const OPEN_CONDITION: Prisma.work_orderWhereInput = {
  released_at: { not: null },
  completed_at: null,
  closed_at: null,
  NOT: { status_code: 'CANCELLED' },
};

/** 정렬 허용 키 넷 — 그 밖은 400 `INVALID`(공유계약 L-4). */
const SORT_FIELDS: Record<string, keyof Prisma.work_orderOrderByWithRelationInput> = {
  priorityNo: 'priority_no',
  plannedStartAt: 'planned_start_at',
  workOrderNo: 'work_order_no',
  statusCode: 'status_code',
};

/** 관리자 진행현황 화면의 파생 정렬은 기간이 92일 이하일 때만 계산한다. */
export function achievementSortDirection(query: WorkOrderListQuery): 'asc' | 'desc' | null {
  const [key, direction = 'asc', extra] = (query.sort ?? '').split(',');
  if (key !== 'achievementRate') return null;
  const from = query.plannedStartFrom === undefined ? NaN : new Date(query.plannedStartFrom).getTime();
  const to = query.plannedStartTo === undefined ? NaN : new Date(query.plannedStartTo).getTime();
  if (extra !== undefined || (direction !== 'asc' && direction !== 'desc')
    || !Number.isFinite(from) || !Number.isFinite(to) || to <= from
    || to - from > 92 * 86_400_000) {
    throw one(field('sort', ERROR_CODE.INVALID,
      '달성률 정렬은 계획 시작 기간이 92일 이하일 때만 사용할 수 있습니다.'));
  }
  return direction;
}

export function achievementOrderedIds(
  candidates: Array<{ work_order_id: bigint; order_qty: Prisma.Decimal; work_order_result_total: { good_qty: Prisma.Decimal } | null }>,
  direction: 'asc' | 'desc',
): bigint[] {
  return candidates.map((row) => ({ id: row.work_order_id,
    rate: row.order_qty.isZero() ? null
      : (row.work_order_result_total?.good_qty ?? new Prisma.Decimal(0)).dividedBy(row.order_qty),
  })).sort((left, right) => {
    if (left.rate === null || right.rate === null) {
      if (left.rate !== right.rate) return left.rate === null ? 1 : -1;
    } else {
      const compared = left.rate.comparedTo(right.rate);
      if (compared !== 0) return direction === 'asc' ? compared : -compared;
    }
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  }).map((row) => row.id);
}

/** `releasable` 자신은 뺀 나머지 전부 — 서비스가 후보 집합을 좁힌 뒤 `work_order_id` 필터를 얹는다. */
export function buildWorkOrderWhere(
  query: WorkOrderListQuery,
  /** `includeBomChildren` 일 때 `itemQ` 품목의 BOM 하위 품목 — 비어 있지 않으면 품목 조건에 OR 로 더한다. */
  bomChildItemIds: readonly bigint[] = [],
  /** 작업 이력에서 `q` 와 번호가 같은 생산 LOT 을 만든 W/O — 비어 있지 않으면 번호 검색에 OR 로 더한다. */
  lotWorkOrderIds: readonly bigint[] = [],
  /** `plannedEquipmentId` 설비의 소속 생산라인 — 있으면 설비 미정 W/O 를 이 라인으로 좁힌다. */
  equipmentLineId: bigint | null = null,
): Prisma.work_orderWhereInput {
  const byNumber: Prisma.work_orderWhereInput | undefined = query.q === undefined ? undefined
    : { work_order_no: { contains: query.q, mode: Prisma.QueryMode.insensitive } };
  const clauses: Prisma.work_orderWhereInput[] = [
    query.workOrderIds === undefined ? {} : { work_order_id: { in: query.workOrderIds } },
    eq('production_plan_id', query.productionPlanId),
    // ⚠ 직접 칸이 없다 — 계획을 경유해 잇는다(계약 ⌜서버가 계획을 경유해 잇는다⌝).
    query.productionOrderId === undefined ? {} : { production_plan: { production_order_id: query.productionOrderId } },
    statusWhere(query.statusCode),
    // `false` 도 «비어 있다»의 여집합이다 — 미지정과 다르다.
    query.released === undefined ? {} : { released_at: query.released ? { not: null } : null },
    // ⛔ 중단 구간을 담을 표가 없어 상태 문자열로 근사한다 — 설계 미정(문의 035 · R-19).
    query.held === undefined ? {} : { status_code: query.held ? 'SUSPENDED' : { not: 'SUSPENDED' } },
    query.open === undefined ? {} : query.open ? OPEN_CONDITION : { NOT: OPEN_CONDITION },
    eq('po_mismatch', query.poMismatch),
    query.finalized === undefined ? {} : { work_order_final_close: query.finalized ? { isNot: null } : { is: null } },
    // `predecessor_work_order_id = value` 인 의존 행을 가진(=이 W/O 가 그 후속인) 것만.
    query.successorOfWorkOrderId === undefined
      ? {}
      : {
          work_order_dependency_work_order_dependency_successor_work_order_idTowork_order: {
            some: { predecessor_work_order_id: query.successorOfWorkOrderId },
          },
        },
    // ⚠ 직접 칸이 아니다 — routingOperationId → routing_operation.process_id 1단 조인.
    query.processId === undefined ? {} : { routing_operation: { process_id: query.processId } },
    query.plantId === undefined ? {} : workOrderPlantWhere(query.plantId),
    eq('production_line_id', query.productionLineId),
    plannedEquipmentWhere(query.plannedEquipmentId, query.includeUnplannedEquipment, equipmentLineId),
    query.plannedMoldId === undefined ? {} : { OR: [
      { planned_mold_id: query.plannedMoldId },
      { work_order_resource_assignment: { some: { resource_type_code: 'MOLD', mold_id: BigInt(query.plannedMoldId) } } },
    ] },
    eq('planned_shift_id', query.plannedShiftId),
    itemWhere(query.itemQ, bomChildItemIds),
    eq('item_id', query.itemId),
    eq('work_order_type_code', query.workOrderTypeCode),
    query.excludeWorkOrderTypeCode === undefined ? {} : { work_order_type_code: { not: query.excludeWorkOrderTypeCode } },
    plannedStartWhere(query.plannedStartFrom, query.plannedStartTo),
    query.updatedSince === undefined ? {} : { updated_at: { gte: new Date(query.updatedSince) } },
    // ⛔ ERP W/O 번호는 이 축으로 검색되지 않는다(계약 자인) — `work_order_no` 만 본다.
    byNumber === undefined ? {} : lotWorkOrderIds.length === 0 ? byNumber : { OR: [byNumber, { work_order_id: { in: [...lotWorkOrderIds] } }] },
    workHistoryWhere(query),
  ].filter((clause) => Object.keys(clause).length > 0);
  return clauses.length === 0 ? {} : { AND: clauses };
}

/**
 * W/O 의 공장 — 라인의 공장이 기준이다. 라인은 배포 때 정해지므로(`release-plan.ts` 의 `lineErrors`) 배포 전 W/O(재작업 발행 직후 등)는
 * 라인이 없어 계획의 ERP W/O 공장으로 본다 — 그래야 배포 전 지시도 보인다. 단말 범위와 `plantId` 조건이 같이 쓴다.
 */
export function workOrderPlantWhere(plantId: bigint | number): Prisma.work_orderWhereInput {
  return {
    OR: [
      { production_line: { plant_id: plantId } },
      { production_line_id: null, production_plan: { production_order: { plant_id: plantId } } },
    ],
  };
}

/**
 * 설비 W/O 목록 — `includeUnplannedEquipment` 면 아직 설비가 정해지지 않은 W/O 도 함께 낸다(그 설비에서 시작할 수 있다).
 * 설비가 생산라인에 속하면 설비 미정 W/O 는 그 라인 W/O 만이다 — 사출기마다 라인이 하나라 다른 호기 W/O 가 섞이지 않는다
 * (사용자 결정 2026-12-11 · 2026-12-16). 라인이 없는 설비는 좁힐 기준이 없어 설비 미정 W/O 를 모두 낸다.
 * 설비 축이 없으면 그 스위치는 뜻이 없다 — 무시한다.
 */
function plannedEquipmentWhere(equipmentId?: number, includeUnplanned?: boolean, lineId: bigint | null = null): Prisma.work_orderWhereInput {
  if (equipmentId === undefined) return {};
  const assigned = [
    { planned_equipment_id: equipmentId },
    { work_order_resource_assignment: { some: { resource_type_code: 'EQUIPMENT', equipment_id: BigInt(equipmentId) } } },
  ];
  if (includeUnplanned !== true) return { OR: assigned };
  return { OR: [...assigned, lineId === null ? { planned_equipment_id: null } : { planned_equipment_id: null, production_line_id: lineId }] };
}

function itemWhere(itemQ: string | undefined, bomChildItemIds: readonly bigint[]): Prisma.work_orderWhereInput {
  const q = itemQ?.trim();
  if (!q) return {};
  const matched = { item: itemMatchWhere(q) };
  return bomChildItemIds.length === 0 ? matched : { OR: [matched, { item_id: { in: [...bomChildItemIds] } }] };
}

/** «계획 시작 시각» 반열림(From 이상·To 미만) — 비워도 400 이 아니다(계약 자인 · `plan.md` §5 규칙 11). */
function plannedStartWhere(from?: string, to?: string): Prisma.work_orderWhereInput {
  if (from === undefined && to === undefined) return {};
  return {
    planned_start_at: {
      ...(from === undefined ? {} : { gte: new Date(from) }),
      ...(to === undefined ? {} : { lt: new Date(to) }),
    },
  };
}

/**
 * 쉼표로 여러 상태를 받는다(장부 P-108) — 「진행·완료」처럼 묶어 보는 기본 필터가 한 값으로는 서지 않는다.
 * 값 하나면 지금과 같은 일치다.
 */
function statusWhere(statusCode: string | undefined): Prisma.work_orderWhereInput {
  const codes = statusCodesOf(statusCode);
  if (codes === undefined) return {};
  return codes.length === 1 ? { status_code: codes[0] } : { status_code: { in: codes } };
}

function statusCodesOf(statusCode: string | undefined): string[] | undefined {
  if (statusCode === undefined) return undefined;
  const codes = statusCode.split(',').map((code) => code.trim()).filter((code) => code !== '');
  if (codes.length === 0) {
    throw one(field('statusCode', ERROR_CODE.INVALID, '상태가 비어 있습니다. 상태를 하나 이상 고르거나 이 조건을 빼세요.'));
  }
  return codes;
}

/** 끝난 W/O 는 쌓이기만 한다 — 이 상태들만 고르면 대상이 늘 작다. */
const OPEN_STATUSES: readonly string[] = ['PLANNED', 'CONFIRMED', 'RELEASED', 'IN_PROGRESS', 'SUSPENDED', 'COMPLETED'];

/**
 * 판정 필터는 실적 합을 W/O 마다 세므로 대상을 묶는다 — 달성률 정렬과 같은 기간(계획 시작 92일 이하)이 있거나,
 * 끝나지 않은 상태만 골랐을 때만 받는다. 마감 대상 목록(진행·중단 + 판정)은 기간 없이 쓰인다(장부 P-108).
 */
export function assertJudgmentScope(query: WorkOrderListQuery): void {
  if (query.completionJudgmentCode === undefined) return;
  const codes = statusCodesOf(query.statusCode);
  if (codes !== undefined && codes.every((code) => OPEN_STATUSES.includes(code))) return;
  const from = query.plannedStartFrom === undefined ? NaN : new Date(query.plannedStartFrom).getTime();
  const to = query.plannedStartTo === undefined ? NaN : new Date(query.plannedStartTo).getTime();
  if (Number.isFinite(from) && Number.isFinite(to) && to > from && to - from <= 92 * 86_400_000) return;
  throw one(field('completionJudgmentCode', ERROR_CODE.INVALID,
    '판정으로 거르려면 계획 시작 기간(92일 이하)을 정하거나, 마감·취소를 뺀 상태만 고르세요.'));
}

function eq(column: string, value: unknown): Prisma.work_orderWhereInput {
  return value === undefined ? {} : ({ [column]: value } as Prisma.work_orderWhereInput);
}

/**
 * 허용 키 넷 밖·방향 밖은 400 `INVALID` 다. 동률은 PK asc 로 닫는다(I-3 `inbound-receipt-query.service.ts` 선례).
 * 계획 시작 시각이 없는 W/O 는 방향과 관계없이 맨 뒤다 — Postgres 는 desc 에서 빈 값을 맨 앞에 둔다(POP 목록 규칙 · 사용자 결정 2026-12-10).
 */
export function buildOrderBy(sort?: string): Prisma.work_orderOrderByWithRelationInput[] {
  const [key, direction] = (sort ?? 'priorityNo,asc').split(',');
  const dbField = Object.prototype.hasOwnProperty.call(SORT_FIELDS, key) ? SORT_FIELDS[key] : undefined;
  if (dbField === undefined || (direction !== undefined && direction !== 'asc' && direction !== 'desc')) {
    throw one(field('sort', ERROR_CODE.INVALID, `${Object.keys(SORT_FIELDS).join(' · ')} 중 하나이고 asc·desc 만 받는다.`));
  }
  const dir = direction === 'desc' ? 'desc' : 'asc';
  const primary: Prisma.work_orderOrderByWithRelationInput = dbField === 'planned_start_at' ? { planned_start_at: { sort: dir, nulls: 'last' } } : { [dbField]: dir };
  return [primary, { work_order_id: 'asc' }];
}
