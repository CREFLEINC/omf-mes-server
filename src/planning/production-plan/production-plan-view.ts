import { Prisma } from '@prisma/client';

import { toDateString } from '../../common/master';
import { omitEmpty } from '../../common/http/omit-empty';
import { PlanningCalendarDay } from '../../core/calendar/working-day';
import { MES_MANAGED_OPERATION } from '../../core/work-order';
import { DefaultMap, assignResources, pairKey, readDefaultMapsOf } from './resource-assign';
import { cycleTimeEstimate, standardCycleQty, standardCycleTimeSeconds } from './standard-cycle-time';
import { calendarsOfPlans } from './plan-date-calendar';
import { isPlanCancelled, readCarriedOver } from './plan-quantity';

/** 계약 `ProductionPlan` 매퍼. ⛔ `splitOfPlanId` 는 응답에 없다(쓰기 전용, A11). */
export type ProductionPlanRow = Prisma.production_planGetPayload<object>;
export type ProductionPlanView = ReturnType<typeof productionPlanView>;

/** 계획일 판정은 응답마다 그때의 캘린더로 다시 한다 — 휴일·판정 불가는 경고 정보다. */
export async function planViews(client: Prisma.TransactionClient, rows: readonly ProductionPlanRow[]): Promise<ProductionPlanView[]> {
  if (rows.length === 0) return [];
  const orders = await client.production_order.findMany({
    where: { production_order_id: { in: [...new Set(rows.map((row) => row.production_order_id))] } },
    select: {
      production_order_id: true, production_order_no: true, plant_id: true, item_id: true, status_code: true, is_mes_internal: true, erp_order_no: true,
      item: { select: { item_code: true, item_name: true, name_ko: true, name_vi: true } },
    },
  });
  const [days, operations, maps, workOrders, carriedOver] = await Promise.all([
    calendarsOfPlans(client, rows),
    client.routing_operation.findMany({
      where: { routing_id: { in: [...new Set(rows.map((row) => row.routing_id))] }, ...MES_MANAGED_OPERATION },
      orderBy: [{ routing_id: 'asc' }, { operation_seq: 'asc' }],
      select: { routing_id: true, routing_operation_id: true, process_id: true, equipment_required: true, mold_required: true, standard_cycle_time_sec: true },
    }),
    readDefaultMapsOf(client, orders.map((order) => ({ plantId: order.plant_id, itemId: order.item_id }))),
    client.work_order.findMany({
      where: { production_plan_id: { in: rows.map((row) => row.production_plan_id) } },
      select: { production_plan_id: true, status_code: true },
    }),
    readCarriedOver(client, rows.map((row) => row.production_plan_id)),
  ]);
  const statusesOf = new Map<bigint, string[]>();
  for (const work of workOrders) {
    const planId = work.production_plan_id as bigint;
    statusesOf.set(planId, [...(statusesOf.get(planId) ?? []), work.status_code]);
  }
  const orderOf = new Map(orders.map((order) => [order.production_order_id, order]));
  const byRouting = new Map<bigint, typeof operations>();
  for (const operation of operations) byRouting.set(operation.routing_id, [...(byRouting.get(operation.routing_id) ?? []), operation]);
  return rows.map((row, index) => {
    const order = orderOf.get(row.production_order_id) as (typeof orders)[number];
    const routingOperations = byRouting.get(row.routing_id) ?? [];
    const bottleneck = bottleneckOf(routingOperations, maps.get(pairKey(order.plant_id, order.item_id)) ?? []);
    return productionPlanView(row, days[index], {
      productionOrderNo: order.production_order_no,
      // 계획판이 오더·품목·W/O 를 계획마다 따로 부르지 않게(클라이언트 성능 점검 S-2).
      productionOrderStatusCode: order.status_code,
      isMesInternal: order.is_mes_internal,
      erpOrderNo: order.erp_order_no,
      itemId: Number(order.item_id),
      itemCode: order.item.item_code,
      itemName: order.item.item_name,
      itemNameKo: order.item.name_ko,
      itemNameVi: order.item.name_vi,
      allWorkOrdersCancelled: isPlanCancelled(statusesOf.get(row.production_plan_id) ?? []),
      carriedOverQty: carriedOver.get(row.production_plan_id)?.toNumber() ?? 0,
    }, bottleneck);
  });
}

/**
 * 병목 — 1개당 시간(표준 C/T ÷ 기준 수량)이 가장 긴 공정. 기준 수량은 확정이 배정할 기본 금형의 사용 캐비티다(사용자 2026-12-02).
 * C/T 가 빈 공정이 하나라도 있으면 병목을 정하지 않는다.
 */
export function bottleneckOf(
  operations: readonly { routing_operation_id: bigint; process_id: bigint; equipment_required: boolean; mold_required: boolean; standard_cycle_time_sec: Prisma.Decimal | null }[],
  maps: readonly DefaultMap[],
): Bottleneck | null {
  if (operations.length === 0 || !operations.every((operation) => standardCycleTimeSeconds(operation.standard_cycle_time_sec) !== null)) return null;
  const resources = assignResources(operations.map((operation) => ({
    routingOperationId: operation.routing_operation_id,
    processId: operation.process_id,
    equipmentRequired: operation.equipment_required,
    moldRequired: operation.mold_required,
  })), maps);
  return operations
    .map((operation) => ({
      cycleTime: operation.standard_cycle_time_sec as Prisma.Decimal,
      cycleQty: standardCycleQty(operation.mold_required, resources.get(operation.routing_operation_id)?.moldActiveCavity),
    }))
    .reduce((max, next) => (next.cycleTime.div(next.cycleQty).gt(max.cycleTime.div(max.cycleQty)) ? next : max));
}

interface Bottleneck {
  cycleTime: Prisma.Decimal;
  cycleQty: number;
}

/** 계획이 속한 ERP W/O · 품목과 그 계획의 W/O 판정 — 응답 칸 그대로다. */
export interface PlanOrderFacts {
  productionOrderNo: string;
  productionOrderStatusCode: string;
  isMesInternal: boolean;
  erpOrderNo: string | null;
  itemId: number;
  itemCode: string;
  itemName: string;
  itemNameKo: string | null;
  itemNameVi: string | null;
  allWorkOrdersCancelled: boolean;
  carriedOverQty: number;
}

export function productionPlanView(row: ProductionPlanRow, day: PlanningCalendarDay, order: PlanOrderFacts, bottleneck: Bottleneck | null = null) {
  return omitEmpty({
    productionPlanId: Number(row.production_plan_id),
    productionOrderId: Number(row.production_order_id),
    ...order,
    planNo: row.plan_no,
    planDate: toDateString(row.plan_date) as string,
    plannedQty: Number(row.planned_qty),
    ...cycleTimeEstimate(row.planned_qty, bottleneck?.cycleTime ?? null, bottleneck?.cycleQty ?? 1),
    uomId: Number(row.uom_id),
    bomId: Number(row.bom_id),
    routingId: Number(row.routing_id),
    plannedLineId: id(row.planned_line_id),
    plannedShiftId: id(row.planned_shift_id),
    lineSequenceNo: row.line_sequence_no ?? undefined,
    setupMinutes: row.setup_minutes ?? undefined,
    statusCode: row.status_code,
    confirmedAt: at(row.confirmed_at),
    confirmedBy: id(row.confirmed_by),
    remarks: row.remarks ?? undefined,
    versionNo: row.version_no,
    planDateSourceCode: row.plan_date_source_code,
    planDateCalendar: day,
    // 시스템이 고른 날이 그 뒤 휴일이 된 작성중 계획만 — 사용자가 고른 날은 경고만 한다.
    planDateReviewRequired: row.status_code === 'DRAFT' && row.plan_date_source_code === 'SYSTEM' && day.statusCode === 'HOLIDAY',
  });
}

const id = (value: bigint | null): number | undefined => (value === null ? undefined : Number(value));
const at = (value: Date | null): string | undefined => (value === null ? undefined : value.toISOString());
