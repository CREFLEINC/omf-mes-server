import { Prisma } from '@prisma/client';

import { FgResolution, fgLocationOf } from '../../core/erp-warehouse/fg-location';
import { WORK_ORDER_DEFAULT_PRIORITY, WORK_ORDER_DEFAULT_TYPE, WORK_ORDER_INITIAL_STATUS } from '../../core/work-order';
import { PlanWindow } from './plan-window';
import { OperationResource } from './resource-assign';

/** 트랜잭션을 열기 «전»에 읽어 둔 전개 재료(§3-1 ①~③). */
export interface PlanToExpand {
  productionPlanId: number;
  statusCode: string;
  itemId: bigint;
  plannedQty: Prisma.Decimal;
  uomId: bigint;
  operationIds: bigint[];
  /** 계획의 교대(사용자 2026-12-02) — 전개분의 교대가 된다. 라인 없는 계획·교대 없는 옛 계획은 null. */
  shiftId: bigint | null;
  /** 계획 교대의 시작~끝, 교대가 없으면 계획일의 근무일 하루 — 전개분 전부가 같은 창을 갖는다. */
  window: PlanWindow;
  /** 계획의 라인과 그 라인의 기본 위치 셋. 계획에 라인이 없으면 넷 다 비운다. */
  line: PlanLine;
  /** ERP W/O 의 입고 창고(`SL_CD`) 판정 — 완제품 위치는 라인이 아니라 이것을 따른다. */
  fg: FgResolution;
  /** 생산품이 재공창고에 남는 반제품(`semi-in-process.ts`) — 완제품 위치를 비운다. */
  staysInProcess: boolean;
  /** 공정별 기본 매핑의 설비·금형. 매핑이 없는 공정은 키가 없다. */
  resources: Map<bigint, OperationResource>;
  /** 품목 기본 라인과 그 기본 위치 셋(`item-default-line.ts`) — 계획에 라인이 없을 때 설비 라인보다 먼저 쓴다. 연결이 없으면 null. */
  itemLine: PlanLine | null;
  /** 배정 설비의 라인별 기본 위치 셋 — 계획에도 품목에도 라인이 없을 때 W/O 라인을 설비에서 얻는다. */
  equipmentLines: Map<bigint, PlanLine>;
  dependencies: { predecessor_operation_id: bigint; successor_operation_id: bigint; dependency_type_code: string }[];
}

export interface PlanLine {
  productionLineId: bigint | null;
  defaultFgLocationId: bigint | null;
  defaultScrapLocationId: bigint | null;
}

/**
 * 계획 제안 확정이 공정마다 실어 보내는 4M — 있으면 계획 라인·기본 매핑 대신 그대로 쓴다. 검증은 보내는 쪽이 끝냈다.
 * 창은 계획일과 교대로 정한 것이다(`plan-window.ts`).
 */
export interface WorkOrderSupplement {
  productionLineId: bigint;
  equipmentId: bigint | null;
  moldId: bigint | null;
  workerId: bigint | null;
  shiftId: bigint | null;
  defaultFgLocationId: bigint;
  defaultScrapLocationId: bigint | null;
  window: PlanWindow;
}

/** 마스터(`routing_operation_dependency`)에 칸이 없다 — 기본값을 명시한다(§3-4). */
const REQUIRED_QTY_RULE = 'AVAILABLE_GOOD_QTY';

/**
 * 라인·기본 위치 셋을 계획 라인에서(없으면 품목 기본 라인, 그것도 없으면 배정 설비의 라인에서) 미리 채운다 — 배포가 기본 위치 셋을 요구하는데 W/O 마다 4M 에서
 * 고르게 하면 하루 수백 건을 손으로 넣어야 한다. 계약 생성 규칙과 다른 동작이다(`docs/계약-선행-수정항목.md`).
 * `operation_settings_snapshot` 은 안 쓴다 — `:release` 가 뜬다(I-6).
 * 완제품 위치는 계획의 모든 공정 W/O 에 같은 값을 둔다. ERP 목적지의 의미는 마지막 공정에 있고 중간 공정 값은 배포 필수 검사를 위해 같은 값을 둔다.
 */
export function workOrderRows(
  plan: PlanToExpand,
  workOrderNos: string[],
  appUserId: number | undefined,
  supplements?: ReadonlyMap<bigint, WorkOrderSupplement>,
): Prisma.work_orderCreateManyInput[] {
  return plan.operationIds.map((routingOperationId, index) => {
    const supplement = supplements?.get(routingOperationId);
    const resource = plan.resources.get(routingOperationId);
    const line = lineOf(plan, resource);
    const row = {
      work_order_no: workOrderNos[index],
      production_plan_id: BigInt(plan.productionPlanId),
      routing_operation_id: routingOperationId,
      item_id: plan.itemId,
      order_qty: plan.plannedQty,
      uom_id: plan.uomId,
      planned_start_at: plan.window.plannedStartAt,
      planned_end_at: plan.window.plannedEndAt,
      production_line_id: line.productionLineId,
      default_fg_location_id: plan.staysInProcess ? null : fgLocationOf(plan.fg, line.defaultFgLocationId).locationId,
      default_scrap_location_id: null,
      planned_equipment_id: resource?.equipmentId ?? null,
      planned_mold_id: resource?.moldId ?? null,
      planned_shift_id: plan.shiftId,
      work_order_type_code: WORK_ORDER_DEFAULT_TYPE,
      priority_no: WORK_ORDER_DEFAULT_PRIORITY,
      status_code: WORK_ORDER_INITIAL_STATUS,
      created_by: appUserId ?? null,
      updated_by: appUserId ?? null,
    };
    if (supplement === undefined) return row;
    return {
      ...row,
      planned_start_at: supplement.window.plannedStartAt,
      planned_end_at: supplement.window.plannedEndAt,
      production_line_id: supplement.productionLineId,
      default_fg_location_id: supplement.defaultFgLocationId,
      default_scrap_location_id: null,
      planned_equipment_id: supplement.equipmentId,
      planned_mold_id: supplement.moldId,
      responsible_worker_id: supplement.workerId,
      // 공정마다 고른 교대가 먼저고, 고르지 않은 공정은 계획의 교대를 따른다(4M 에서 바꿀 수 있다).
      planned_shift_id: supplement.shiftId ?? plan.shiftId,
    };
  });
}

function lineOf(plan: PlanToExpand, resource: OperationResource | undefined): PlanLine {
  if (plan.line.productionLineId !== null) return plan.line;
  // 품목 기본 라인은 품목 단위라 계획 라인처럼 모든 공정에 둔다 — 설비 라인은 설비가 배정된 공정에만 선다.
  if (plan.itemLine !== null) return plan.itemLine;
  if (resource?.equipmentLineId == null) return plan.line;
  return plan.equipmentLines.get(resource.equipmentLineId) ?? plan.line;
}

/**
 * 공정 의존 M 쌍을 W/O 의존으로 옮긴다. ⛔ `createManyAndReturn` 의 반환 «순서»에 기대지
 * 않는다 — 공정 id 로 짝짓는다(R-7 · 한 확정에 공정 id 는 유일하다).
 */
export function dependencyRows(plan: PlanToExpand, workOrderIdOf: Map<bigint, bigint>, appUserId: number | undefined): Prisma.work_order_dependencyCreateManyInput[] {
  return plan.dependencies.map((dependency) => ({
    predecessor_work_order_id: workOrderIdOf.get(dependency.predecessor_operation_id) as bigint,
    successor_work_order_id: workOrderIdOf.get(dependency.successor_operation_id) as bigint,
    dependency_type_code: dependency.dependency_type_code,
    required_qty_rule_code: REQUIRED_QTY_RULE,
    created_by: appUserId ?? null,
  }));
}
