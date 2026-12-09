import { Prisma } from '@prisma/client';

import { InventoryPostingService, inProcessQty, lockInProcessRows } from '../../core/inventory-posting';
import { PRODUCTION_LOT_TYPE, Tx } from '../../core/lot';
import { CONSUMPTION_CANCELLED } from '../../core/lot/counted-consumption';
import { IN_PROCESS_WAREHOUSE } from '../../core/material-issue/production-warehouse';
import { workOrderIssueLines } from '../../core/material-issue/work-order-issues';
import { localDate } from '../../planning/production-plan/plan-window';
import { postInProcessInput, restoreInProcessInput } from '../material-consumption/in-process-input';
import { CONSUMPTION_STATUS, LOT_NORMAL } from '../material-consumption/material-consumption.constants';
import { expectedConsumption } from '../work-order/expected-consumption';
import { inProcessInputLines } from '../work-order/in-process-inputs';
import { isTrackingSystemWorkOrder } from '../work-order/tracking-work-order';
import { ACTIVE_RESULT_WHERE } from '../work-order/work-order-progress';

/** 서버가 실적에 맞춰 재공에서 뺀 투입 기록의 유형 — 사람이 스캔한 것이 아니라 어느 LOT 을 실제로 썼는지는 추정이다. */
export const IN_PROCESS_AUTO_CONSUMPTION = 'IN_PROCESS_AUTO';

export interface AutoDeduction {
  workOrderId: number;
  /** 이번 실적(정정이면 정정 행) — 투입 번호와 멱등 키가 여기서 나온다. */
  productionResultId: bigint;
  productionResultNo: string;
  occurredAt: Date;
  /** 단말이 보낸 영업일. 없으면 실적 시각의 공장 현지 날짜다(C-8). */
  businessDate: string | undefined;
  workerId: bigint | null | undefined;
  appUserId: number | undefined;
}

/**
 * 자재 투입 스캔을 쓰지 않는 공정의 W/O 는 실적만큼 재공의 BOM 자재를 서버가 뺀다(사용자 결정 2026-12-09 — 「재공에 있는 것을 가져다
 * 쓴다. 어떤 LOT 을 썼는지는 알기 어려우니 경고로 보인다」). 품목마다 기대 소모(BOM × 실적 합)와 지금까지 받은 양(재공 투입 + 채움)의 차이를 맞춘다.
 * - 모자라면 먼저 만든 생산 LOT 부터 재공에 있는 만큼 뺀다. 재공이 모자라도 실적은 받는다 — 남은 차이는 최종 마감 대조가 부족으로 막는다.
 * - 실적 정정으로 기대가 줄면 나중에 뺀 자동 투입부터 통째로 되돌리고(역원장), 넘치게 되돌린 양은 다시 뺀다.
 * - 이 W/O 로 출고된 품목은 건드리지 않는다 — 출고가 그 품목의 소모다. 추적 시스템 연동 W/O 도 제외다(백플러시가 따로 뺀다).
 * ⛔ 실적 등록 트랜잭션 안에서 부른다 — W/O 가 잠겨 있어 한 W/O 의 맞춤은 한 줄로 선다.
 */
export async function syncInProcessAutoDeduction(tx: Tx, posting: InventoryPostingService, input: AutoDeduction): Promise<void> {
  const workOrderId = BigInt(input.workOrderId);
  const workOrder = await tx.work_order.findUnique({
    where: { work_order_id: workOrderId },
    select: {
      work_order_type_code: true, routing_operation_id: true, routing_operation: { select: { material_input_managed: true } },
      production_plan: {
        select: { bom_id: true, bom: { select: { base_qty: true } }, production_order: { select: { plant: { select: { plant_id: true, timezone_code: true } } } } },
      },
    },
  });
  const plan = workOrder?.production_plan ?? null;
  if (workOrder === null || plan === null || workOrder.routing_operation.material_input_managed) return;
  const plant = plan.production_order.plant;
  // 재공창고가 없는 공장은 볼 것이 없다 — 스캔을 쓰지 않는 공정의 실적 대부분이 여기서 끝난다.
  if ((await tx.warehouse.count({ where: { plant_id: plant.plant_id, warehouse_type_code: IN_PROCESS_WAREHOUSE } })) === 0) return;
  if (await isTrackingSystemWorkOrder(tx, workOrderId)) return;

  const sums = (await tx.production_result.aggregate({
    where: { work_order_id: workOrderId, ...ACTIVE_RESULT_WHERE },
    _sum: { good_qty: true, defect_qty: true, hold_qty: true, scrap_qty: true, rework_qty: true },
  }))._sum;
  const producedTotal = Object.values(sums).reduce<Prisma.Decimal>((total, qty) => total.plus(qty ?? 0), new Prisma.Decimal(0));
  const expected = await expectedConsumption(tx, {
    bomId: plan.bom_id, baseQty: plan.bom.base_qty, workOrderTypeCode: workOrder.work_order_type_code,
    routingOperationId: workOrder.routing_operation_id, producedTotal, today: localDate(input.occurredAt, plant.timezone_code),
  });
  const [issues, inputs, autos, items, fills] = await Promise.all([
    workOrderIssueLines(tx, workOrderId),
    inProcessInputLines(tx, workOrderId),
    tx.material_consumption.findMany({
      where: { work_order_id: workOrderId, consumption_type_code: IN_PROCESS_AUTO_CONSUMPTION, status_code: { not: CONSUMPTION_CANCELLED } },
      orderBy: { material_consumption_id: 'desc' }, select: { material_consumption_id: true, item_id: true, input_qty: true },
    }),
    tx.item.findMany({ where: { item_id: { in: [...expected.keys()] } }, select: { item_id: true, base_uom_id: true } }),
    tx.work_order_close_adjustment.groupBy({ by: ['item_id'], where: { work_order_id: workOrderId, kind_code: 'FILL', cancelled_at: null }, _sum: { qty: true } }),
  ]);
  const filled = new Map(fills.map((row) => [row.item_id, row._sum.qty ?? new Prisma.Decimal(0)]));
  const issued = new Set(issues.map((row) => row.itemId));
  const stockUom = new Map(items.map((item) => [item.item_id, item.base_uom_id]));
  let seq = 0;
  for (const [itemId, target] of expected) {
    const uomId = stockUom.get(itemId);
    if (target === null || uomId === undefined || issued.has(itemId)) continue;
    // 채움(소모 조정)으로 이미 채운 양도 받은 양이다 — 빼고 세면 정정 때 그만큼을 재공에서 한 번 더 뺀다.
    let received = inputs.filter((row) => row.itemId === itemId).reduce((sum, row) => sum.plus(row.qty), filled.get(itemId) ?? new Prisma.Decimal(0));
    for (const auto of autos.filter((row) => row.item_id === itemId)) {
      if (received.lessThanOrEqualTo(target)) break;
      await tx.material_consumption.update({
        where: { material_consumption_id: auto.material_consumption_id },
        data: {
          status_code: CONSUMPTION_CANCELLED, remarks: `실적 정정(${input.productionResultNo})으로 자동 차감을 되돌림`,
          updated_at: new Date(), updated_by: input.appUserId ?? null, version_no: { increment: 1 },
        },
      });
      await restoreInProcessInput(tx, posting, { materialConsumptionId: auto.material_consumption_id, occurredAt: input.occurredAt, appUserId: input.appUserId });
      received = received.minus(auto.input_qty);
    }
    let need = target.minus(received);
    if (!need.greaterThan(0)) continue;
    // 스캔 투입과 같은 문 — 정상 상태의 생산 LOT 만, LOT 단위(= 품목 재고 단위)로 뺀다. 먼저 만든 LOT 부터.
    const lots = await tx.lot.findMany({
      where: {
        item_id: itemId, lot_type_code: PRODUCTION_LOT_TYPE, status_code: LOT_NORMAL, uom_id: uomId,
        inventory_balance: { some: { available_qty: { gt: 0 }, warehouse: { plant_id: plant.plant_id, warehouse_type_code: IN_PROCESS_WAREHOUSE } } },
      },
      orderBy: [{ created_at: 'asc' }, { lot_id: 'asc' }], select: { lot_id: true },
    });
    for (const { lot_id: lotId } of lots) {
      if (!need.greaterThan(0)) break;
      const take = Prisma.Decimal.min(need, inProcessQty((await lockInProcessRows(tx, [lotId])).get(lotId)));
      if (!take.greaterThan(0)) continue;
      seq += 1;
      const consumptionNo = `${input.productionResultNo}-A${seq}`;
      const row = await tx.material_consumption.create({
        data: {
          consumption_no: consumptionNo, work_order_id: workOrderId, item_id: itemId, lot_id: lotId, consumption_type_code: IN_PROCESS_AUTO_CONSUMPTION,
          input_qty: take, uom_id: uomId, occurred_at: input.occurredAt, worker_id: input.workerId ?? null, status_code: CONSUMPTION_STATUS,
          idempotency_key: `${IN_PROCESS_AUTO_CONSUMPTION}:${input.productionResultId}:${lotId}`, created_by: input.appUserId ?? null,
        },
      });
      await postInProcessInput(tx, posting, {
        materialConsumptionId: row.material_consumption_id, consumptionNo, plantId: plant.plant_id, itemId, lotId, qty: take, uomId,
        occurredAt: input.occurredAt, businessDate: input.businessDate ?? localDate(input.occurredAt, plant.timezone_code), appUserId: input.appUserId,
      });
      need = need.minus(take);
    }
  }
}
