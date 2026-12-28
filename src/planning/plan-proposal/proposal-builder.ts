import { Prisma } from '@prisma/client';

import { toDateString } from '../../common/master';
import { AdjustedPlanDate, PlanningCalendarDay, adjustPlanDate, keepUserDate } from '../../core/calendar/working-day';
import { FgResolution, FgSource, fgLocationOf } from '../../core/erp-warehouse/fg-location';
import { MOLD_DOUBLE_BOOKED } from '../../production/work-order/mold-occupancy';
import { checkCalibration, checkDoubleBooked, checkMoldDoubleBooked, checkMoldLife, localToday } from '../../production/work-order/validation';
import { defaultBomOf } from '../production-plan/master-choice';
import { standardCycleQty } from '../production-plan/standard-cycle-time';
import { PlanWindow, dayStartOf, dayWindow, localDate, shiftWindow, timeOfColumn } from '../production-plan/plan-window';
import { PlanQuantities, isPlanCancelled, planQuantities, sumPlanQty } from '../production-plan/plan-quantity';
import { OperationNeed, assignResources, pairKey } from '../production-plan/resource-assign';
import {
  ProposalIssue,
  ProposalKind,
  ProposalReason,
  ProposalReasonCode,
  ProposalStatus,
  basisHash,
  blockIssue,
  calendarKey,
  draftPlanDate,
  draftPlanKey,
  masterIssue,
  newPlanKey,
  plansToPropose,
  proposedPlanDate,
  reasonsOf,
  statusOf,
  warnIssue,
} from './proposal-policy';
import { ExistingDraftAction } from './plan-set-rules';
import { OperationRow, OrderRow, PlanRow, ProposalFacts, fgOf, routingFor } from './proposal-reader';
import { resourceFindings } from './resource-rules';

export interface ProposalWorkOrder {
  operation: OperationRow;
  predecessors: { routingOperationId: bigint; dependencyTypeCode: string }[];
  proposedQty: Prisma.Decimal;
  /** 기준 수량 — 배정한 금형의 사용 캐비티(금형이 필요한 공정만), 그 밖은 1. */
  cycleQty: number;
  window: PlanWindow;
  productionLineId: bigint | null;
  equipmentId: bigint | null;
  moldId: bigint | null;
  defaultFgLocationId: bigint | null;
  /** 완제품 위치가 어디서 왔는가 — W/O 마다 다른 것은 라인 기본값뿐이라 이 칸만 W/O 에 둔다. */
  defaultFgLocationSource: FgSource;
  defaultScrapLocationId: bigint | null;
  issues: ProposalIssue[];
}

export interface ProposalPlan {
  key: string;
  source: 'NEW' | 'EXISTING_DRAFT';
  saved?: PlanRow;
  planDate: string;
  /** SYSTEM 이면 휴일 보정을 했고 basis.calendar 가 보정에 쓴 날을 본다. USER 는 보정하지 않고 경고만 낸다. */
  planDateSourceCode: 'SYSTEM' | 'USER';
  dated: AdjustedPlanDate;
  proposedQty: Prisma.Decimal;
  uomId: bigint;
  bom: { id: bigint; code: string; version: number };
  routing: { id: bigint; code: string; version: number };
  plannedLineId: bigint | null;
  /** 계획 교대 — 라인을 정한 작성중 계획의 저장값. 새 계획은 라인이 없어 null 이다(사용자 2026-12-02). */
  plannedShiftId: bigint | null;
  workOrders: ProposalWorkOrder[];
  issues: ProposalIssue[];
}

export interface ProposalBasis {
  productionOrder: string;
  plans: string;
  bom: string;
  routing: string;
  resources: string;
  calendar: string;
}

export interface Proposal {
  order: OrderRow;
  kind: ProposalKind;
  status: ProposalStatus;
  reasons: ProposalReason[];
  quantities: PlanQuantities;
  plans: ProposalPlan[];
  issues: ProposalIssue[];
  basis: ProposalBasis;
  /** ERP W/O 의 입고 창고(`SL_CD`) 판정 — 공정 W/O 의 완제품 위치가 이것을 따른다. */
  fg: FgResolution;
  /** 이 ERP W/O 의 작성중 계획 — 제안이 그것을 바탕으로 했든(REVIEW_DRAFT) 아니든 요약으로 보인다. */
  drafts: ExistingDraft[];
  /** 사람이 나누거나 더한 새 계획(제안에 없는 new-N)의 기준 — 시스템 날짜·기본 BOM·Routing. 계획을 세울 수 없으면 null. */
  newPlanTemplate: ProposalPlan | null;
}

export interface ExistingDraft {
  row: PlanRow;
  lineCode: string | null;
  lineName: string | null;
  createdByName: string | null;
  /** 이 작성중 계획을 분할 원본으로 가리키는 다른 계획(같이 지울 작성중 계획은 빼고). */
  splitChildIds: bigint[];
}

const CONFIRMED = 'CONFIRMED';
const CANCELLED = 'CANCELLED';

/**
 * 읽은 사실에서 ERP W/O 마다 제안을 만든다 — 쓰지 않는다. `now` 는 계획일·교정 기한의 「오늘」이다.
 * `action` 은 작성중 계획이 있는 ERP W/O 의 바탕이다 — CONTINUE 면 작성중 계획, 아니면 대체할 새 계획.
 */
export function buildProposals(facts: ProposalFacts, now: Date, action: ExistingDraftAction = 'REPLACE'): Map<bigint, Proposal> {
  return new Map(facts.orders.map((order) => [order.production_order_id, buildOne(facts, order, now, action)]));
}

function buildOne(facts: ProposalFacts, order: OrderRow, now: Date, action: ExistingDraftAction): Proposal {
  const saved = facts.plans.get(order.production_order_id) ?? [];
  const qtyFacts = saved.map((plan) => ({
    plan,
    confirmed: plan.status_code === CONFIRMED,
    cancelled: isPlanCancelled(plan.work_order.map((workOrder) => workOrder.status_code)),
    plannedQty: plan.planned_qty,
    ...plan.supply,
  }));
  const { confirmedQty, draftQty } = sumPlanQty(qtyFacts, order.order_qty);
  const quantities = planQuantities(order.order_qty, confirmedQty, draftQty);
  const drafts = qtyFacts.filter((fact) => !fact.confirmed).map((fact) => fact.plan);
  const result = (kind: ProposalKind, plans: ProposalPlan[], issues: ProposalIssue[], newPlanTemplate: ProposalPlan | null = null): Proposal => {
    const reasons = reasonsOf([...issues, ...plans.flatMap((plan) => [...plan.issues, ...plan.workOrders.flatMap((workOrder) => workOrder.issues)])]);
    const basis = { ...basisOf(facts, order, saved), calendar: calendarBasis(plans) };
    return {
      order, kind, status: statusOf(kind, order.status_code === CANCELLED, reasons), reasons, quantities, plans, issues, basis, fg: fgOf(facts, order),
      drafts: drafts.map((row) => existingDraftOf(facts, row, drafts)), newPlanTemplate,
    };
  };

  if (order.status_code === CANCELLED) {
    return result('NOT_PROPOSABLE', [], [blockIssue('ORDER_CANCELLED', '취소된 ERP W/O 는 계획하지 않습니다.')]);
  }
  // 자동 W/O 실행기가 계획·확정·배포한다 — 사람이 세운 계획이 하나라도 있으면 실행기가 그 ERP W/O 를 다시 고르지 않는다.
  if (facts.autoPlants.has(order.plant_id)) return result('AUTO_WORK_ORDER', [], []);
  if (confirmedQty.gte(order.order_qty)) {
    // 확정분으로 이미 채웠는데 작성중 계획이 남았다 — 확정하면 넘친다. 이 화면에서는 풀 수 없고 계획 화면에서 줄이거나 지운다.
    const leftover = qtyFacts.some((fact) => !fact.confirmed)
      ? [blockIssue('DRAFT_PLAN_EXCEEDS_ORDER', `확정 계획이 이미 ERP W/O 수량을 채웠는데 작성중 계획(${draftQty.toString()})이 남아 있습니다. 계획 화면에서 작성중 계획을 줄이거나 삭제하세요.`)]
      : [];
    return result('KEEP_CONFIRMED', [], leftover);
  }

  const choice = plansToPropose(drafts, order.order_qty, confirmedQty, action);
  const bomRows = facts.boms.get(order.item_id) ?? [];
  const bomId = defaultBomOf(bomRows.map((bom) => bom.bom_id));
  const masterIssues: ProposalIssue[] = bomId === null ? [masterIssue('BOM_DEFAULT_REQUIRED')] : [];
  const today = localDate(now, order.plant.timezone_code);
  const newTarget = {
    key: newPlanKey(0), saved: undefined, ...datedOf(facts, order, null, proposedPlanDate(toDateString(order.planned_start_date), today), 'SYSTEM'),
    qty: order.order_qty.minus(confirmedQty), lineId: null, shiftId: null,
  };
  const targets = choice.kind === 'NEW_PLAN'
    ? [newTarget]
    // 작성중 계획의 계획일이 지났으면 오늘로 낸다 — 확정은 지난 계획일을 받지 않는다(저장값은 saved 에 남는다).
    : choice.drafts.map((plan) => {
        const savedDate = toDateString(plan.plan_date) as string;
        const start = draftPlanDate(savedDate, today);
        const source = start !== savedDate || plan.plan_date_source_code === 'SYSTEM' ? 'SYSTEM' : 'USER';
        return {
          key: draftPlanKey(plan.production_plan_id), saved: plan, ...datedOf(facts, order, plan.planned_line_id, start, source), qty: plan.planned_qty,
          lineId: plan.planned_line_id, shiftId: plan.planned_line_id === null ? null : plan.planned_shift_id,
        };
      });

  const routed = targets.map((target) => ({ target, routing: routingFor(facts, order, target.saved?.routing_id ?? null) }));
  for (const { routing } of routed) {
    if (routing.reason !== undefined) masterIssues.push(masterIssue(routing.reason));
    else if ((facts.operations.get(routing.routingId as bigint) ?? []).length === 0) masterIssues.push(masterIssue('ROUTING_OPERATION_REQUIRED'));
  }
  if (masterIssues.length > 0) return result('NOT_PROPOSABLE', [], dedupe(masterIssues));

  const bom = bomRows[0];
  const toPlan = ({ target, routing }: (typeof routed)[number]): ProposalPlan => {
    const routingRow = facts.routings.get(routing.routingId as bigint);
    const workOrders = workOrdersOf(facts, order, routing.routingId as bigint, target.planDate, target.qty, target.lineId, target.shiftId, now);
    const issues = [
      ...(choice.kind === 'REVIEW_DRAFT' && quantities.remainingQty.lt(0)
        ? [blockIssue('PLAN_QTY_EXCEEDS_ORDER', `작성중 계획을 더하면 ERP W/O 수량을 넘습니다 — 잔량 ${quantities.remainingQty.toString()}. 계획 수량을 줄이세요.`, 'plannedQty')]
        : []),
      ...slotIssues(facts, target),
      ...planDateIssues(target.dated),
    ];
    return {
      key: target.key,
      source: target.saved === undefined ? 'NEW' : 'EXISTING_DRAFT',
      ...(target.saved === undefined ? {} : { saved: target.saved }),
      planDate: target.planDate,
      planDateSourceCode: target.planDateSourceCode,
      dated: target.dated,
      proposedQty: target.qty,
      uomId: order.uom_id,
      bom: { id: bom.bom_id, code: bom.bom_code, version: bom.bom_version },
      routing: { id: routing.routingId as bigint, code: routingRow?.routing_code ?? '', version: routingRow?.routing_version ?? 0 },
      plannedLineId: target.lineId,
      plannedShiftId: target.shiftId,
      workOrders,
      issues,
    };
  };
  const plans = routed.map(toPlan);
  warnSiblingDoubleBooking(plans);
  return result(choice.kind, plans, [], choice.kind === 'NEW_PLAN' ? plans[0] : templateOf(facts, order, newTarget, toPlan));
}

/**
 * 한 칸(라인·계획일·교대)에 계획 하나 — 작성중 계획이 제안하는 칸에 살아 있는 다른 계획이 있으면 보완 필요로 낸다. 빈 칸을 대신 고르지 않는다
 * (어느 교대·날로 옮길지는 사람이 정한다). 확정의 판정(`proposal-confirm-check.ts` · `plan-slot.ts`)과 같은 칸·같은 「살아 있음」이다.
 */
function slotIssues(facts: ProposalFacts, target: { saved?: PlanRow; planDate: string; lineId: bigint | null; shiftId: bigint | null }): ProposalIssue[] {
  if (target.lineId === null || target.shiftId === null) return [];
  const occupant = facts.slotPlans.find((plan) => plan.planned_line_id === target.lineId && plan.planned_shift_id === target.shiftId
    && toDateString(plan.plan_date) === target.planDate && plan.production_plan_id !== target.saved?.production_plan_id);
  if (occupant === undefined) return [];
  return [blockIssue('LINE_SHIFT_OCCUPIED', `그 라인·날짜·교대에는 이미 계획(${occupant.plan_no})이 있습니다. 다른 교대나 날짜를 고르세요.`, 'plannedShiftId')];
}

/** 이어서 할 때 사람이 더하는 새 계획의 기준 — 새 계획 제안과 같은 날짜·Routing 규칙. Routing 을 정하지 못하면 새 계획을 받지 않는다. */
function templateOf<T extends { saved?: PlanRow }>(facts: ProposalFacts, order: OrderRow, target: T, toPlan: (routed: { target: T; routing: ReturnType<typeof routingFor> }) => ProposalPlan): ProposalPlan | null {
  const routing = routingFor(facts, order, null);
  if (routing.routingId === null || (facts.operations.get(routing.routingId) ?? []).length === 0) return null;
  return toPlan({ target, routing });
}

/** 같은 ERP W/O 의 다른 공정 W/O 와 설비·금형 시간이 겹치는가 — 재검증(`proposal-warnings.ts`)과 같은 비교. 저장된 W/O 와 겹친 것은 이미 냈다. */
function warnSiblingDoubleBooking(plans: readonly ProposalPlan[]): void {
  const rows = plans.flatMap((plan) => plan.workOrders);
  const windowOf = (row: ProposalWorkOrder) => ({ planned_start_at: row.window.plannedStartAt, planned_end_at: row.window.plannedEndAt });
  rows.forEach((row, index) => {
    const others = rows.filter((_, at) => at !== index);
    if (row.equipmentId !== null && !row.issues.some((issue) => issue.code === 'EQUIPMENT_DOUBLE_BOOKED')) {
      const rivals = others.filter((other) => other.equipmentId !== null).map((other) => ({ planned_equipment_id: other.equipmentId, production_line_id: other.productionLineId, ...windowOf(other) }));
      for (const finding of checkDoubleBooked([row.equipmentId], { ...windowOf(row), production_line_id: row.productionLineId }, rivals)) row.issues.push(blockIssue('EQUIPMENT_DOUBLE_BOOKED', finding.message, finding.field));
    }
    if (row.moldId !== null && !row.issues.some((issue) => issue.code === MOLD_DOUBLE_BOOKED)) {
      const rivals = others.flatMap((other) => other.moldId === null ? [] : [{ mold_id: other.moldId, production_line_id: other.productionLineId, ...windowOf(other) }]);
      for (const finding of checkMoldDoubleBooked([row.moldId], { ...windowOf(row), production_line_id: row.productionLineId }, rivals)) row.issues.push(blockIssue(MOLD_DOUBLE_BOOKED, finding.message, finding.field));
    }
  });
}

function existingDraftOf(facts: ProposalFacts, row: PlanRow, drafts: readonly PlanRow[]): ExistingDraft {
  const line = row.planned_line_id === null ? undefined : facts.draftFacts.lines.get(row.planned_line_id);
  const draftIds = new Set(drafts.map((draft) => draft.production_plan_id));
  return {
    row,
    splitChildIds: (facts.draftFacts.splitChildren.get(row.production_plan_id) ?? []).filter((id) => !draftIds.has(id)),
    lineCode: line?.code ?? null,
    lineName: line?.name ?? null,
    createdByName: row.created_by === null ? null : (facts.draftFacts.users.get(row.created_by) ?? null),
  };
}

/**
 * 공정마다 W/O 제안 — 라인·설비·금형은 확정 전개(`expand.ts`)와 같은 배정이다. 창은 계획에 교대가 있으면 그 교대의 시작~끝, 없으면 근무일 하루다
 * (공정마다의 교대는 제안하지 않는다 — 확정이 「공정이 고른 교대, 없으면 계획의 교대」로 정하는 것과 같은 창).
 */
function workOrdersOf(
  facts: ProposalFacts,
  order: OrderRow,
  routingId: bigint,
  planDate: string,
  qty: Prisma.Decimal,
  planLineId: bigint | null,
  planShiftId: bigint | null,
  now: Date,
): ProposalWorkOrder[] {
  const operations = facts.operations.get(routingId) ?? [];
  const needs: OperationNeed[] = operations.map((operation) => ({
    routingOperationId: operation.routing_operation_id,
    processId: operation.process_id,
    equipmentRequired: operation.equipment_required,
    moldRequired: operation.mold_required,
  }));
  const maps = (facts.maps.get(pairKey(order.plant_id, order.item_id)) ?? []).map((row) => row.map);
  const resources = assignResources(needs, maps);
  // 계획 확정(`expand.ts` 의 `lineOf`)과 같은 순서 — 품목 기본 라인은 계획 라인처럼 W/O 전부에 선다.
  const orderLineId = planLineId ?? facts.itemLines.get(pairKey(order.plant_id, order.item_id)) ?? null;
  const shifts = facts.shifts.get(order.plant_id) ?? [];
  const activeStarts = shifts.filter((shift) => shift.is_active).map((shift) => timeOfColumn(shift.start_time));
  // 저장된 계획 교대는 그 뒤 사용 중지됐어도 그 시각을 쓴다(확정과 같다).
  const planShift = planShiftId === null ? undefined : shifts.find((shift) => shift.shift_id === planShiftId);
  const available = planShift === undefined
    ? dayWindow(planDate, dayStartOf(activeStarts), order.plant.timezone_code)
    : shiftWindow(planDate, { startTime: timeOfColumn(planShift.start_time), endTime: timeOfColumn(planShift.end_time) }, order.plant.timezone_code);
  const dependencies = facts.dependencies.get(routingId) ?? [];
  const today = localToday(now, order.plant.timezone_code);
  const fg = fgOf(facts, order);

  return operations.map((operation) => {
    const resource = resources.get(operation.routing_operation_id);
    const cycleQty = standardCycleQty(operation.mold_required, resource?.moldActiveCavity);
    const window = available;
    const lineId = orderLineId ?? resource?.equipmentLineId ?? null;
    const line = lineId === null ? undefined : facts.lines.get(lineId);
    const fgPick = fgLocationOf(fg, line?.default_fg_location_id ?? null);
    const values = {
      productionLineId: lineId,
      equipmentId: resource?.equipmentId ?? null,
      moldId: resource?.moldId ?? null,
      defaultFgLocationId: fgPick.locationId,
      defaultScrapLocationId: null,
    };
    const equipmentIds = resource?.equipmentId == null ? [] : [resource.equipmentId];
    const moldIds = resource?.moldId == null ? [] : [resource.moldId];
    const findings = [
      ...checkCalibration(equipmentIds, facts.equipments, today),
      ...checkMoldLife(moldIds, facts.molds),
      ...checkDoubleBooked(equipmentIds, { planned_start_at: window.plannedStartAt, planned_end_at: window.plannedEndAt, production_line_id: lineId }, facts.rivals),
      ...checkMoldDoubleBooked(moldIds, { planned_start_at: window.plannedStartAt, planned_end_at: window.plannedEndAt, production_line_id: lineId }, facts.moldRivals),
    ];
    return {
      operation,
      predecessors: dependencies
        .filter((dependency) => dependency.successor_operation_id === operation.routing_operation_id)
        .map((dependency) => ({ routingOperationId: dependency.predecessor_operation_id, dependencyTypeCode: dependency.dependency_type_code })),
      proposedQty: qty,
      cycleQty,
      window,
      ...values,
      defaultFgLocationSource: fgPick.source,
      issues: [
        ...resourceFindings(order.plant_id, values, facts, fg).map((finding) => blockIssue(finding.code, finding.message, finding.field)),
        ...findings.map((finding) => finding.severity === 'BLOCK' ? blockIssue(finding.code as ProposalReasonCode, finding.message, finding.field) : warnIssue(finding.code, finding.message, finding.field)),
      ],
    };
  });
}

/**
 * 변경 감지 값. 판(`version_no`)을 올리지 않는 칸도 잡게 기준의 «내용»을 해시한다. 다른 W/O 의 배정처럼 수시로 바뀌는 것은 넣지 않는다.
 * ⛔ 작성중 계획의 판은 반드시 넣는다 — 확정이 If-Match 없이 이 값으로 저장 충돌을 막는다.
 */
function basisOf(facts: ProposalFacts, order: OrderRow, saved: readonly PlanRow[]): Omit<ProposalBasis, 'calendar'> {
  const routings = facts.usableRoutings.get(pairKey(order.plant_id, order.item_id)) ?? [];
  const routingIds = new Set([...routings.map((row) => row.routing_id), ...saved.filter((plan) => plan.status_code !== CONFIRMED).map((plan) => plan.routing_id)]);
  const maps = facts.maps.get(pairKey(order.plant_id, order.item_id)) ?? [];
  const equipmentIds = new Set(maps.map((row) => row.map.equipmentId).filter((id) => id !== null));
  const lineIds = new Set([
    ...saved.filter((plan) => plan.status_code !== CONFIRMED).map((plan) => plan.planned_line_id),
    facts.itemLines.get(pairKey(order.plant_id, order.item_id)) ?? null,
    ...maps.map((row) => row.map.equipmentLineId),
  ].filter((id) => id !== null));
  const fg = fgOf(facts, order);
  const locationIds = new Set([
    ...[...lineIds].flatMap((id) => {
      const line = facts.lines.get(id);
      return line === undefined ? [] : [line.default_fg_location_id];
    }),
    fg.kind === 'ERP_STORAGE_LOCATION' ? fg.location.id : null,
  ].filter((id) => id !== null));
  return {
    productionOrder: basisHash([order.version_no, order.order_qty, order.status_code, order.plant_id, order.item_id, order.uom_id, order.planned_start_date, order.erp_storage_location_code]),
    // 확정 계획의 W/O 는 「모두 취소됐는가」와 수량 합(만든 수량 + 만들 예정 + 소멸)만 든다 — 지시수량 안에서 실적이 쌓이는 동안은 합이 같아 409 가 나지 않는다.
    plans: basisHash(saved.map((plan) => [plan.production_plan_id, plan.version_no, plan.status_code, isPlanCancelled(plan.work_order.map((workOrder) => workOrder.status_code)), plan.supply.producedQty.plus(plan.supply.openQty).plus(plan.supply.writtenOffQty)])),
    bom: basisHash((facts.boms.get(order.item_id) ?? []).map((bom) => [bom.bom_id, bom.bom_version, bom.version_no])),
    routing: basisHash([
      routings.map((row) => [row.routing_id, row.is_default, row.status_code, row.effective_from, row.effective_to, row.version_no]),
      [...routingIds].sort(compare).map((id) => [
        id,
        (facts.operations.get(id) ?? []).map((row) => [row.routing_operation_id, row.operation_seq, row.process_id, row.equipment_required, row.mold_required, row.version_no, row.standard_cycle_time_sec ?? null]),
        (facts.dependencies.get(id) ?? []).map((row) => [row.predecessor_operation_id, row.successor_operation_id, row.dependency_type_code]),
      ]),
    ]),
    resources: basisHash([
      order.plant.timezone_code,
      // 결정된 창고·위치와 그 활성 여부. 창고가 꺼지거나 만들어지면 판정(kind·reason)이 바뀌고, 이름은 넣지 않는다.
      fg.kind === 'ERP_STORAGE_LOCATION' ? [fg.kind, fg.erpCode, fg.warehouse.id, fg.location.id, fg.location.isActive]
        : fg.kind === 'LINK_FAILED' ? [fg.kind, fg.erpCode, fg.reason] : [fg.kind],
      maps.map((row) => [row.item_resource_map_id, row.version_no, row.map]),
      // 설비·금형은 판정에 드는 칸만 — 교정 기한·타수와 그것이 올리는 판은 WARN 에만 쓰고 넣지 않는다(수시로 바뀐다).
      [...equipmentIds].sort(compare).map((id) => {
        const row = facts.equipments.get(id);
        return row === undefined ? null : [id, row.plant_id, row.status_code, row.is_active, row.production_line_id];
      }),
      maps.map((row) => row.map.moldId).filter((id) => id !== null).sort(compare).map((id) => {
        const row = facts.molds.get(id);
        return row === undefined ? null : [id, row.plant_id, row.status_code, row.is_active];
      }),
      [...lineIds].sort(compare).map((id) => facts.lines.get(id)),
      [...facts.locations.values()].filter((row) => locationIds.has(row.location_id)),
      facts.shifts.get(order.plant_id) ?? [],
    ]),
  };
}

/** 시스템이 정한 날짜만 보정한다. 판정은 읽기가 같은 키로 미리 읽어 두었다. */
function datedOf(facts: ProposalFacts, order: OrderRow, lineId: bigint | null, start: string, source: 'SYSTEM' | 'USER') {
  const days = facts.calendar.get(calendarKey(order.plant_id, lineId, start));
  if (days === undefined) throw new Error(`근무일 판정을 읽지 않았다: ${calendarKey(order.plant_id, lineId, start)}`);
  const dated = source === 'SYSTEM' ? adjustPlanDate(days) : keepUserDate(days[0]);
  return { planDate: dated.planDate, planDateSourceCode: source, dated };
}

function planDateIssues(dated: AdjustedPlanDate): ProposalIssue[] {
  const why = dated.adjustment.outcomeCode === 'NOT_ADJUSTED_SEARCH_LIMIT' ? ` 다음 ${dated.adjustment.searchLimitDays}일 안에 휴일이 아닌 날이 없어 옮기지 않았습니다.` : '';
  return planDayIssues(dated.planDate, dated.day, why);
}

/** 휴일·판정 불가는 확정을 막지 않는다 — WARN 이다. 제안과 재검증이 같은 문장을 낸다. */
export function planDayIssues(planDate: string, day: PlanningCalendarDay, why = ''): ProposalIssue[] {
  if (day.statusCode === 'HOLIDAY') return [warnIssue('PLAN_DATE_HOLIDAY', `계획일 ${planDate} 은 휴일입니다.${why} 그대로 확정할 수 있습니다.`, 'planDate')];
  if (day.statusCode === 'UNDETERMINED') {
    return [warnIssue('PLAN_DATE_UNDETERMINED', `계획일 ${planDate} 이 근무일인지 판정할 수 없습니다 — 작업 캘린더에 날짜가 없고 공장 근무일 정책이 없습니다.`, 'planDate')];
  }
  return [];
}

/** 시스템이 정한 날짜의 보정에 쓴 날만 — 사용자가 고른 날짜는 휴일이 돼도 경고만 바뀐다. */
function calendarBasis(plans: readonly ProposalPlan[]): string {
  return basisHash(plans.filter((plan) => plan.planDateSourceCode === 'SYSTEM').map((plan) => [plan.key, plan.dated.usedDays.map((day) => [day.date, day.statusCode])]));
}

/** 같은 Routing 을 쓰는 작성중 계획이 여럿이면 같은 기준정보 사유가 거듭 생긴다. */
function dedupe(issues: readonly ProposalIssue[]): ProposalIssue[] {
  const seen = new Set<string>();
  return issues.filter((issue) => (seen.has(issue.code) ? false : (seen.add(issue.code), true)));
}

const compare = (a: bigint, b: bigint): number => (a < b ? -1 : a > b ? 1 : 0);
