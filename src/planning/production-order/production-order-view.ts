import { Prisma } from '@prisma/client';
import type { WorklistReason, WorklistState } from './production-order-worklist';

import { omitEmpty } from '../../common/http/omit-empty';
import { toDateString } from '../../common/master';
import type { InProcessWarehouse } from '../../core/erp-warehouse/semi-in-process';
import type { MasterReason } from '../production-plan/master-choice';
import { PlanQuantities, PlanSupply } from '../production-plan/plan-quantity';
import { AutoPlanView } from './auto-plan';
import type { AutoWorkOrderState } from './auto-work-order-state';
import { ProductionOrderProgressStatus } from './production-order-progress';

/** 계약 `ProductionOrder` 매퍼. ⛔ 파생 두 칸(expanded/plannedWorkOrderCount)은
 * 행이 없어도 0 을 낸다(키 생략이 아니다 — I-24.md §5-1). 나머지는 `omitEmpty`. */
export type ProductionOrderRow = Prisma.production_orderGetPayload<object>;
export type ProductionOrderChangeFieldRow = Prisma.production_order_change_fieldGetPayload<object>;

/**
 * 서버가 «수량 → 계획 시작일 → 납기 → 상태» 고정 순으로 낸다(§5-4) — 화면이 정렬하지 않는다.
 * `PLANNED_START_DATE` 는 계약 enum 밖이다 — ERP 가 바꾸는 날짜가 시작일뿐이라 서버가 더했다(장부 P-66).
 */
export const CHANGED_FIELD_ORDER = ['ORDER_QTY', 'PLANNED_START_DATE', 'DUE_DATE', 'STATUS_CODE'] as const;
const FIELD_LABEL: Record<(typeof CHANGED_FIELD_ORDER)[number], string> = {
  ORDER_QTY: '수량',
  PLANNED_START_DATE: '계획 시작일',
  DUE_DATE: '납기',
  STATUS_CODE: '상태',
};

export interface ProductionOrderChangedField {
  field: string;
  label: string;
  beforeText: string;
  afterText: string;
  beforeQty: number | null;
}
export interface ProductionOrderLastChange {
  receivedAt: string;
  changedFields: ProductionOrderChangedField[];
}
export interface ProductionOrderAcknowledgement {
  acknowledgedAt: Date;
  acknowledgedBy: bigint | null;
  acknowledgeDecisionCode: string | null;
}
export interface ProductionOrderExtras {
  expandedWorkOrderCount: number;
  plannedWorkOrderCount: number;
  progressStatusCode?: ProductionOrderProgressStatus;
  acknowledgement?: ProductionOrderAcknowledgement;
  lastChange?: ProductionOrderLastChange;
  autoPlan?: AutoPlanView | null;
  worklistState?: WorklistState;
  worklistReasons?: WorklistReason[];
  masterDataReasons?: MasterReason[];
  releasePendingWorkOrderCount?: number;
  liveWorkOrderCount?: number;
  quantities?: PlanQuantities & PlanSupply;
  itemGroup?: { code?: string; name?: string };
  /** `SL_CD` 가 연결된 MES 창고 — 연결하지 못했거나 `SL_CD` 가 없으면 없다. */
  erpStorageWarehouse?: { id: bigint; code: string; name: string };
  /** 반제품 생산품이 남는 공장의 재공창고 — 완제품이거나 재공창고가 없는 공장이면 없다. */
  inProcessWarehouse?: InProcessWarehouse;
  autoWorkOrder?: AutoWorkOrderState;
}

export type ProductionOrderView = ReturnType<typeof productionOrderView>;

export function productionOrderView(row: ProductionOrderRow, extras: ProductionOrderExtras) {
  const ack = extras.acknowledgement;
  return omitEmpty({
    productionOrderId: Number(row.production_order_id),
    productionOrderNo: row.production_order_no,
    erpOrderNo: row.erp_order_no ?? undefined,
    ...(row.is_mes_internal ? { isMesInternal: true } : {}),
    parentProductionOrderId: id(row.parent_production_order_id),
    bomLevel: row.bom_level,
    businessUnitId: Number(row.business_unit_id),
    plantId: Number(row.plant_id),
    itemId: Number(row.item_id),
    orderQty: Number(row.order_qty),
    uomId: Number(row.uom_id),
    dueDate: toDateString(row.due_date) ?? undefined,
    // ↓ ERP 가 보낸 계획 시작일(계약 밖 · 장부 P-66)과 생산입고 송신에 돌려줄 원본 값.
    plannedStartDate: toDateString(row.planned_start_date) ?? undefined,
    // MES 가 처음 받은 시각(점검 7) — ERP 변경 재수신 시각은 lastChange.receivedAt 이다.
    receivedAt: row.created_at.toISOString(),
    erpOperationNo: row.erp_operation_no ?? undefined,
    erpStorageLocationCode: row.erp_storage_location_code ?? undefined,
    erpStorageWarehouse: extras.erpStorageWarehouse === undefined ? undefined : {
      id: Number(extras.erpStorageWarehouse.id), code: extras.erpStorageWarehouse.code, name: extras.erpStorageWarehouse.name,
    },
    inProcessWarehouse: extras.inProcessWarehouse,
    erpReworkFlag: row.erp_rework_flag ?? undefined,
    statusCode: row.status_code,
    acknowledgedAt: ack?.acknowledgedAt.toISOString(),
    acknowledgedBy: ack === undefined ? undefined : id(ack.acknowledgedBy),
    acknowledgeDecisionCode: ack?.acknowledgeDecisionCode ?? undefined,
    remarks: row.remarks ?? undefined,
    versionNo: row.version_no,
    expandedWorkOrderCount: extras.expandedWorkOrderCount,
    plannedWorkOrderCount: extras.plannedWorkOrderCount,
    // 계약 밖 칸(장부 P-133).
    progressStatusCode: extras.progressStatusCode,
    lastChange: extras.lastChange,
    autoPlan: extras.autoPlan,
    // 「작업지시 목록」 칩 판정(장부 P-142).
    worklistState: extras.worklistState,
    worklistReasons: extras.worklistReasons,
    masterDataReasons: extras.masterDataReasons,
    releasePendingWorkOrderCount: extras.releasePendingWorkOrderCount,
    liveWorkOrderCount: extras.liveWorkOrderCount,
    // 계획 수량(정의는 plan-quantity.ts) · 품목그룹.
    confirmedPlanQty: extras.quantities?.confirmedQty.toNumber(),
    producedQty: extras.quantities?.producedQty.toNumber(),
    openWorkOrderQty: extras.quantities?.openQty.toNumber(),
    writtenOffQty: extras.quantities?.writtenOffQty.toNumber(),
    draftPlanQty: extras.quantities?.draftQty.toNumber(),
    remainingQty: extras.quantities?.remainingQty.toNumber(),
    // 취소된 ERP W/O 는 계획할 일이 없다 — 상태를 내지 않는다(수량 칸은 그대로).
    planStatusCode: row.status_code === 'CANCELLED' ? undefined : extras.quantities?.status,
    itemGroupCode: extras.itemGroup?.code,
    itemGroupName: extras.itemGroup?.name,
    // 자동 배포 중·실패(사용자 결정 2026-12-22) — 자동 배포할 일이 없으면 키가 없다.
    autoWorkOrderStateCode: extras.autoWorkOrder?.stateCode,
    autoWorkOrderErrorText: extras.autoWorkOrder?.errorText ?? undefined,
  });
}

/** 변경 행 → 계약 `ProductionOrderChangedField[]`. 고정 순으로 «있는 항목만» 낸다.
 * `beforeQty` 는 `ORDER_QTY` 일 때만 값이다. `statusName` 은 페이지 단위 조회 맵을 찾을 뿐이다. */
export function changedFieldsOf(
  rows: readonly ProductionOrderChangeFieldRow[],
  current: Pick<ProductionOrderRow, 'status_code' | 'order_qty' | 'planned_start_date' | 'due_date'>,
  statusName: (code: string) => string,
): ProductionOrderChangedField[] {
  const byCode = new Map(rows.map((row) => [row.field_code, row]));
  return CHANGED_FIELD_ORDER.filter((code) => byCode.has(code)).map((code): ProductionOrderChangedField => {
    const r = byCode.get(code) as ProductionOrderChangeFieldRow;
    const label = FIELD_LABEL[code];
    if (code === 'ORDER_QTY') {
      return {
        field: code,
        label,
        beforeText: r.before_order_qty === null ? '' : r.before_order_qty.toString(),
        afterText: current.order_qty.toString(),
        beforeQty: r.before_order_qty === null ? null : Number(r.before_order_qty),
      };
    }
    if (code === 'PLANNED_START_DATE') {
      return { field: code, label, beforeText: toDateString(r.before_planned_start_date) ?? '', afterText: toDateString(current.planned_start_date) ?? '', beforeQty: null };
    }
    if (code === 'DUE_DATE') {
      return { field: code, label, beforeText: toDateString(r.before_due_date) ?? '', afterText: toDateString(current.due_date) ?? '', beforeQty: null };
    }
    return {
      field: code,
      label,
      beforeText: r.before_status_code === null ? '' : statusName(r.before_status_code),
      afterText: statusName(current.status_code),
      beforeQty: null,
    };
  });
}

const id = (value: bigint | null): number | undefined => (value === null ? undefined : Number(value));
