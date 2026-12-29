import { Prisma } from '@prisma/client';

import { omitEmpty } from '../../common/http/omit-empty';
import { toDateString } from '../../common/master';
import { shiftTimeOf } from '../../core/calendar/shift-crossing';
import type { InProcessWarehouse } from '../../core/erp-warehouse/semi-in-process';
import { WipSourceOperation, wipSourceOperationView } from './wip-source-operation';
import { PreIssuedLotSummaryView, WorkOrderProgressView } from './work-order-progress';

/**
 * 계약 `WorkOrder` · `WorkOrderResourcePlan` 으로 옮기는 자리. 상세(PR ①)와 목록(PR ②)이
 * 같은 매퍼를 쓴다 — 물리 칸 이름 그대로 camelCase 이고 대조표는 I-6.md §2-1 이다.
 *
 * ⛔ 값이 없는 칸은 **키를 생략**한다 — 널을 내리면 계약의 「선택 필드」와 뜻이 갈린다
 * (`plan.md` §5 규칙 7 · 형제 `document-progress-view.ts` 관행).
 * ⛔ 칸들을 인터페이스로 한 벌 더 적지 않는다 — 두 곳에 두면 갈린다. 매퍼가 정본이다.
 */

/** 표시용 파생 칸의 조인 — 물리에 칸이 없다. 공정 셋은 Routing 공정의 공정이다(POP 이 단말 공정 매핑과 견준다). ERP W/O 는 계획을 경유해 잇는다(계약이 그렇게 적었다). */
export const DISPLAY_JOIN = {
  production_plan: { select: {
    production_order_id: true, plan_date: true, created_automatically: true,
    production_order: { select: { production_order_no: true, erp_storage_location_code: true, plant_id: true } },
  } },
  // 「자재 투입 스캔」(피처 017 · 018 FR-014 이름) — POP 투입 화면이 자재 LOT 을 미리 막고 안내한다. 반제품은 대조 대상 W/O 면 받는다.
  routing_operation: { select: { operation_name: true, material_input_managed: true, process: { select: { material_ready_required: true, process_id: true, process_code: true, process_name: true, name_vi: true } } } },
  item: { select: { item_code: true, item_name: true, item_type_code: true } },
  // 「ERP 입고 창고와 다름」을 읽을 때 판정한다 — 완제품 위치의 창고 코드를 ERP W/O 의 SL_CD 와 견준다.
  location_work_order_default_fg_location_idTolocation: { select: { warehouse: { select: { warehouse_code: true } } } },
  // 설비 없는 단말이 W/O 의 계획 설비로 작업 전 점검을 할 때 화면이 그 설비를 보인다.
  equipment: { select: { equipment_code: true, equipment_name: true, name_vi: true } },
  // PDA 자재 투입의 W/O 고르기(client#2917 · 사용자 결정 2026-12-26) — PDA 는 교대·생산라인 마스터를 읽지 못해 이름을 응답이 싣는다.
  shift: { select: { shift_id: true, shift_code: true, shift_name: true, start_time: true, end_time: true } },
  production_line: { select: { production_line_id: true, line_code: true, line_name: true, name_vi: true } },
  // POP 마감의 주체 — 관리웹 마감은 비어 있다.
  closed_worker: { select: { worker_no: true, worker_name: true } },
  // 최종 마감(피처 017) — 줄이 없으면 최종 마감 전이다.
  work_order_final_close: { select: { finalized_at: true, method_code: true, app_user: { select: { user_name: true } } } },
} as const;

export type WorkOrderRow = Prisma.work_orderGetPayload<{ include: typeof DISPLAY_JOIN }>;
export type WorkOrderView = ReturnType<typeof workOrderView>;

export function workOrderView(
  row: WorkOrderRow,
  extras: {
    progress?: WorkOrderProgressView;
    preIssuedLots?: PreIssuedLotSummaryView;
    erpMessageQueued: boolean;
    /** 마감으로 폐번된 선발행 LOT 수 — 상세의 마감된 W/O 만 센다. */
    voidedLotCount?: number;
    /** 관리웹 마감 계정 — POP 마감이면 없다. */
    closedByUser?: { id: bigint; name?: string };
    /** Routing 바로 앞 공정(피처 018 FR-009a) — 없거나 외주면 null. 목록·단건 조회만 싣는다. */
    wipSourceOperation?: WipSourceOperation | null;
    /** 반제품 생산품이 남는 재공창고(`semi-in-process-warehouse.ts`) — 완제품이면 없다. */
    inProcessWarehouse?: InProcessWarehouse;
  },
) {
  return omitEmpty({
    workOrderId: Number(row.work_order_id),
    workOrderNo: row.work_order_no,
    productionPlanId: id(row.production_plan_id),
    routingOperationId: Number(row.routing_operation_id),
    itemId: Number(row.item_id),
    orderQty: Number(row.order_qty),
    lotSize: row.lot_size === null ? undefined : Number(row.lot_size),
    uomId: Number(row.uom_id),
    workOrderTypeCode: row.work_order_type_code,
    parentWorkOrderId: id(row.parent_work_order_id),
    reworkSourceWorkOrderId: id(row.rework_source_work_order_id),
    reworkSourceLotId: id(row.rework_source_lot_id),
    reworkSourceNonconformanceId: id(row.rework_source_nonconformance_id),
    productionLineId: id(row.production_line_id),
    responsibleWorkerId: id(row.responsible_worker_id),
    plannedStartAt: at(row.planned_start_at),
    plannedEndAt: at(row.planned_end_at),
    plannedEquipmentId: id(row.planned_equipment_id),
    plannedMoldId: id(row.planned_mold_id),
    plannedShiftId: id(row.planned_shift_id),
    priorityNo: row.priority_no,
    defaultFgLocationId: id(row.default_fg_location_id),
    defaultScrapLocationId: id(row.default_scrap_location_id),
    operationSettingsSnapshot: (row.operation_settings_snapshot as object | null) ?? undefined,
    statusCode: row.status_code,
    releasedAt: at(row.released_at),
    completedAt: at(row.completed_at),
    completionVarianceReasonCode: row.completion_variance_reason_code ?? undefined,
    closedAt: at(row.closed_at),
    closeDispositionCode: row.close_disposition_code ?? undefined,
    closeJudgmentCode: row.close_judgment_code ?? undefined,
    closedByUserId: id(extras.closedByUser?.id ?? null),
    closedByUserName: extras.closedByUser?.name,
    closedWorkerId: id(row.closed_worker_id),
    closedWorkerNo: row.closed_worker?.worker_no,
    closedWorkerName: row.closed_worker?.worker_name,
    voidedLotCount: extras.voidedLotCount,
    // 마감 전에는 키가 «없다» — 계약 ⌜마감 전에는 비어 있다⌝. 널·false 를 내리지 않는다.
    erpMessageQueued: extras.erpMessageQueued ? true : undefined,
    remarks: row.remarks ?? undefined,
    productionOrderId: id(row.production_plan?.production_order_id ?? null),
    productionOrderNo: row.production_plan?.production_order.production_order_no,
    erpStorageLocationCode: row.production_plan?.production_order.erp_storage_location_code ?? undefined,
    fgWarehouseCode: row.location_work_order_default_fg_location_idTolocation?.warehouse.warehouse_code,
    inProcessWarehouse: extras.inProcessWarehouse,
    // 재공창고에 남는 반제품은 완제품 창고로 가지 않는다 — SL_CD 와 견줄 것이 없다.
    fgWarehouseDiffersFromErp: extras.inProcessWarehouse === undefined && fgDiffersFromErp(
      row.production_plan?.production_order.erp_storage_location_code ?? null,
      row.location_work_order_default_fg_location_idTolocation?.warehouse.warehouse_code ?? null,
    ),
    routingOperationName: row.routing_operation.operation_name,
    materialReadyRequired: row.routing_operation.process.material_ready_required,
    materialInputManaged: row.routing_operation.material_input_managed,
    // 최종 마감 소모 대조 대상(피처 020 FR-017a) — 020 배포 뒤 배포된 W/O 만 true.
    consumptionReconcile: row.consumption_reconcile,
    // 최종 마감 반제품 대조 대상 표시(피처 018 R-3) — 018 배포 뒤 배포된 W/O 만 true. 앞 공정 유무·연동은 대조 판정이 따로 본다.
    wipReconcile: row.wip_reconcile,
    // POP 「반제품 목록에서 고르기」 단추·반제품 대조 줄의 앞 공정(피처 018 FR-009a · K-3).
    wipSourceOperation: extras.wipSourceOperation === undefined ? undefined : wipSourceOperationView(extras.wipSourceOperation),
    // 최종 마감 전에는 세 키가 «없다» — 자동·연동·배포 전 마감은 한 사람이 없다(피처 017 contracts §5).
    finalizedAt: at(row.work_order_final_close?.finalized_at ?? null),
    finalizedByName: row.work_order_final_close?.app_user?.user_name,
    finalizeMethodCode: row.work_order_final_close?.method_code,
    processId: Number(row.routing_operation.process.process_id),
    processCode: row.routing_operation.process.process_code,
    processName: row.routing_operation.process.process_name,
    // 베트남어 화면이 한국어 이름 대신 보인다 — 없으면 null 이고 화면이 한국어 이름을 쓴다.
    processNameVi: row.routing_operation.process.name_vi,
    plannedEquipmentCode: row.equipment?.equipment_code,
    plannedEquipmentName: row.equipment?.equipment_name,
    plannedEquipmentNameVi: row.equipment?.name_vi ?? null,
    // 피킹 지시(`PickingOrder`)와 같은 모양 — 화면이 같은 코드로 그린다. 값이 없으면 이 표의 다른 칸처럼 키를 뺀다.
    planDate: toDateString(row.production_plan?.plan_date ?? null) ?? undefined,
    plannedShift: row.shift === null ? undefined : {
      shiftId: Number(row.shift.shift_id), shiftCode: row.shift.shift_code, shiftName: row.shift.shift_name,
      startTime: shiftTimeOf(row.shift.start_time), endTime: shiftTimeOf(row.shift.end_time),
    },
    productionLine: row.production_line === null ? undefined : {
      productionLineId: Number(row.production_line.production_line_id), lineCode: row.production_line.line_code,
      lineName: row.production_line.line_name, nameVi: row.production_line.name_vi,
    },
    itemCode: row.item.item_code,
    itemName: row.item.item_name,
    poMismatch: row.po_mismatch,
    versionNo: row.version_no,
    updatedAt: row.updated_at.toISOString(),
    progress: extras.progress,
    preIssuedLots: extras.preIssuedLots,
    // ⛔ 상세에 켤 스위치(`withValidation`)가 없다 — 언제나 키 생략(§7-6).
    validation: undefined,
  });
}

export type ResourcePlanRow = Prisma.work_order_resource_assignmentGetPayload<object>;
export type WorkOrderResourcePlanView = ReturnType<typeof workOrderResourcePlanView>;

/**
 * `resourceId` 는 **`resource_type_code` 로 갈라** 그 칸을 읽는다. ⛔ COALESCE 가 아니다 —
 * 판별자를 안 보면 계약 enum 밖 행(`SHIFT`)이 섞였을 때 조용히 틀린 값을 낸다(§2-2).
 * 그 밖 유형은 `resourceId` 키를 생략한다(지어내지 않는다).
 */
export function workOrderResourcePlanView(row: ResourcePlanRow) {
  const byType: Record<string, bigint | null> = { EQUIPMENT: row.equipment_id, WORKER: row.worker_id, MOLD: row.mold_id };
  return omitEmpty({
    workOrderResourcePlanId: Number(row.work_order_resource_assignment_id),
    workOrderId: Number(row.work_order_id),
    resourceTypeCode: row.resource_type_code,
    resourceId: id(byType[row.resource_type_code] ?? null),
  });
}

const id = (value: bigint | null): number | undefined => (value === null ? undefined : Number(value));
const at = (value: Date | null): string | undefined => (value === null ? undefined : value.toISOString());

/**
 * 「ERP 입고 창고와 다름」 — ERP W/O 의 SL_CD 가 있고 완제품 위치의 창고 코드가 그와 다르다(앞뒤 공백 무시 · ERP 창고 연결과 같은 견줌).
 * ERP 는 SL_CD 창고로 입고하고 MES 생산입고 송신은 창고를 싣지 않으므로 참이면 MES 와 ERP 의 재고 위치가 다르다.
 * 계획 제안에서 사람이 바꿨든, 확정 뒤 ERP 가 SL_CD 를 바꿨든 같다 — 누가 바꿨는지는 감사 기록(FG_WAREHOUSE_OVERRIDDEN)이 갖는다.
 */
export function fgDiffersFromErp(erpCode: string | null, fgWarehouseCode: string | null): boolean {
  const erp = erpCode?.trim() ?? '';
  return erp !== '' && fgWarehouseCode !== null && fgWarehouseCode !== erp;
}
