import { Prisma } from '@prisma/client';

import { localDate } from '../../planning/production-plan/plan-window';
import { backflushDemands } from './backflush-demand';
import { plannedLines } from './planned-stock';

/**
 * 생산 창고 채우기의 출고 예정(사용자 결정 2026-12-09) — 그 생산 창고가 출발지인 W/O 출고 요청 줄의 미피킹 양 가운데
 * 생산일(W/O 계획 시작의 공장 현지 날짜)이 `until` 이하인 것만 품목마다 합친다. 계획 시작이 없는 W/O 는 오늘 생산으로 보아 넣는다.
 * 반제품·제품은 채우기 대상이 아니다 — 재공에서 투입 스캔으로 받는다.
 * 추적 시스템 W/O 는 요청 줄이 없어 남은 BOM 소요를 같은 생산일 기준으로 더한다(사용자 결정 2026-12-21).
 */

const IN_PROCESS_ITEM_TYPES = ['SEMI_FINISHED', 'FINISHED'];
const ZERO = new Prisma.Decimal(0);

/** W/O 한 건이 그 품목에 바라는 양. */
export interface WorkOrderDemand {
  workOrderId: bigint;
  /** 공장 현지 생산일 — 계획 시작이 없으면 오늘. */
  productionDate: string;
  qty: Prisma.Decimal;
}

/** 품목마다 W/O 별 출고 예정 — 생산일 순. */
export async function plannedDemand(
  tx: Prisma.TransactionClient,
  input: { warehouseId: bigint; today: string; until: string; timezone: string },
): Promise<Map<bigint, WorkOrderDemand[]>> {
  const rows = [...(await flushedDemand(tx, input)), ...(await requestedDemand(tx, input))]
    .filter((row) => row.productionDate <= input.until)
    .sort((a, b) => a.productionDate.localeCompare(b.productionDate) || (a.workOrderId < b.workOrderId ? -1 : a.workOrderId > b.workOrderId ? 1 : 0));
  const demand = new Map<bigint, WorkOrderDemand[]>();
  for (const { itemId, ...row } of rows) demand.set(itemId, [...(demand.get(itemId) ?? []), row]);
  return demand;
}

export function demandTotal(demands: readonly WorkOrderDemand[]): Prisma.Decimal {
  return demands.reduce((sum, row) => sum.plus(row.qty), ZERO);
}

/** 생산일이 이른 W/O 부터 `covered`(가용 + 들어오는 중)로 덮고, 다 덮지 못한 W/O — 이 품목을 요청하게 만든 W/O 다. */
export function uncoveredWorkOrders(demands: readonly WorkOrderDemand[], covered: Prisma.Decimal): bigint[] {
  let left = Prisma.Decimal.max(covered, ZERO);
  const uncovered = new Set<bigint>();
  for (const { workOrderId, qty } of demands) {
    if (qty.gt(left)) uncovered.add(workOrderId);
    left = Prisma.Decimal.max(left.minus(qty), ZERO);
  }
  return [...uncovered];
}

type ItemDemand = WorkOrderDemand & { itemId: bigint };

async function requestedDemand(
  tx: Prisma.TransactionClient,
  input: { warehouseId: bigint; today: string; timezone: string },
): Promise<ItemDemand[]> {
  const lines = await plannedLines(tx, { warehouseIds: [input.warehouseId] });
  if (lines.length === 0) return [];
  const [requests, excluded] = await Promise.all([
    tx.material_issue_request.findMany({
      where: { material_issue_request_id: { in: [...new Set(lines.map((l) => l.requestId))] }, work_order_id: { not: null } },
      select: { material_issue_request_id: true, work_order: { select: { work_order_id: true, planned_start_at: true } } },
    }),
    tx.item.findMany({
      where: { item_id: { in: [...new Set(lines.map((l) => l.itemId))] }, item_type_code: { in: IN_PROCESS_ITEM_TYPES } },
      select: { item_id: true },
    }),
  ]);
  const workOrderOf = new Map(requests.map((r) => [r.material_issue_request_id, r.work_order]));
  const skip = new Set(excluded.map((row) => row.item_id));
  return lines.flatMap((line) => {
    const workOrder = workOrderOf.get(line.requestId);
    if (workOrder == null || skip.has(line.itemId)) return [];
    const productionDate = workOrder.planned_start_at === null ? input.today : localDate(workOrder.planned_start_at, input.timezone);
    return [{ itemId: line.itemId, workOrderId: workOrder.work_order_id, productionDate, qty: line.plannedQty }];
  });
}

async function flushedDemand(tx: Prisma.TransactionClient, input: { warehouseId: bigint; timezone: string }): Promise<ItemDemand[]> {
  const warehouse = await tx.warehouse.findUnique({ where: { warehouse_id: input.warehouseId }, select: { plant_id: true } });
  if (warehouse === null) return [];
  return backflushDemands(tx, { plantId: warehouse.plant_id, timezone: input.timezone }, input.warehouseId);
}
