import { Prisma } from '@prisma/client';

import { plantPolicyText } from '../../app/policy/plant-policy-text';
import { localDate } from '../../planning/production-plan/plan-window';
import { leafDemandsMany, loadStockUomTable, toStockUom } from '../bom';
import { PRODUCTION_WAREHOUSE } from './production-warehouse';

/** 배포된 W/O — 자재 준비와 같다. */
const RELEASED = ['RELEASED', 'IN_PROGRESS', 'SUSPENDED'];

export interface BackflushDemand {
  workOrderId: bigint;
  workOrderNo: string;
  /** W/O 계획 시작일(공장 현지). 없으면 오늘이다. */
  productionDate: string;
  warehouseId: bigint;
  itemId: bigint;
  /** 재고 단위. */
  qty: Prisma.Decimal;
}

/**
 * 추적 시스템 W/O 의 남은 자재 소요(사용자 결정 2026-12-21). 추적 W/O 는 생산창고 출고 요청을 만들지 않고 실적 때 차감 창고에서 바로
 * 빠진다 — 요청 줄을 수요로 보는 자재 준비·자동 보충에 잡히지 않았다. 차감과 같은 리프 BOM 풀기로 (지시 수량 − 양품 합)의 소요를 낸다.
 * 재고 단위로 환산이 없는 자재는 뺀다 — 차감은 BOM 단위 LOT 만 집으니 재고 단위로 셀 수 없다.
 * 차감 창고(운영 정책 BACKFLUSH_WAREHOUSE)가 없거나 사용 중인 생산창고가 아니면, `only` 를 주었는데 그 창고가 아니면 빈 배열이다.
 */
export async function backflushDemands(
  db: Prisma.TransactionClient,
  plant: { plantId: bigint; timezone: string },
  only?: bigint,
): Promise<BackflushDemand[]> {
  const today = localDate(new Date(), plant.timezone);
  const warehouseId = await backflushWarehouseId(db, plant.plantId, today);
  if (warehouseId === null || (only !== undefined && only !== warehouseId)) return [];
  const workOrders = await db.work_order.findMany({
    // 재작업 W/O 는 원래 W/O 의 자동 계획을 물려받지만 BOM 자재를 새로 쓰지 않는다.
    where: { status_code: { in: RELEASED }, work_order_type_code: { not: 'REWORK' }, production_plan: { created_automatically: true, production_order: { plant_id: plant.plantId } } },
    select: { work_order_id: true, work_order_no: true, order_qty: true, planned_start_at: true, production_plan: { select: { bom_id: true } } },
    orderBy: { work_order_id: 'asc' },
  });
  if (workOrders.length === 0) return [];
  const results = await db.production_result.groupBy({
    by: ['work_order_id'],
    // 정정된 실적은 뺀다(`ACTIVE_RESULT_WHERE` 와 같다). 추적 실적은 양품만 온다.
    where: { work_order_id: { in: workOrders.map((row) => row.work_order_id) }, corrected_by_production_results: { none: {} } },
    _sum: { good_qty: true },
  });
  const good = new Map(results.map((row) => [row.work_order_id, row._sum.good_qty ?? new Prisma.Decimal(0)]));

  const open = workOrders.flatMap((row) => {
    const remaining = row.order_qty.minus(good.get(row.work_order_id) ?? 0);
    if (row.production_plan === null || !remaining.greaterThan(0)) return [];
    const productionDate = row.planned_start_at === null ? today : localDate(row.planned_start_at, plant.timezone);
    return [{ key: row.work_order_id, bomId: row.production_plan.bom_id, qty: remaining, workOrderNo: row.work_order_no, productionDate }];
  });
  const exploded = await leafDemandsMany(db, plant.plantId, open);
  const leaves = open.flatMap(({ key, workOrderNo, productionDate }) =>
    (exploded.get(key) ?? []).map((leaf) => ({ workOrderId: key, workOrderNo, productionDate, leaf })));
  const table = await loadStockUomTable(db, [...new Set(leaves.map(({ leaf }) => leaf.itemId))], today);
  return leaves.flatMap(({ leaf, ...workOrder }) => {
    const stockQty = toStockUom(table, leaf.itemId, leaf.uomId, leaf.qty).stockQty;
    return stockQty === null || !stockQty.greaterThan(0) ? [] : [{ ...workOrder, warehouseId, itemId: leaf.itemId, qty: stockQty }];
  });
}

async function backflushWarehouseId(db: Prisma.TransactionClient, plantId: bigint, today: string): Promise<bigint | null> {
  const code = await plantPolicyText(db, 'BACKFLUSH_WAREHOUSE', plantId, today);
  if (code === null) return null;
  const warehouse = await db.warehouse.findUnique({
    where: { plant_id_warehouse_code: { plant_id: plantId, warehouse_code: code } },
    select: { warehouse_id: true, is_active: true, warehouse_type_code: true },
  });
  return warehouse?.is_active === true && warehouse.warehouse_type_code === PRODUCTION_WAREHOUSE ? warehouse.warehouse_id : null;
}
