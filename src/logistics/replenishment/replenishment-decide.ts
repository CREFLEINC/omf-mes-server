import { Prisma } from '@prisma/client';

import { weeklyWorkingDays } from '../../app/policy/working-days';
import { workDateAfter } from '../../core/calendar/issue-work-date';
import { availableQty, freeQty, lockPairs, pairKey } from '../../core/material-issue/planned-stock';
import { ReplenishmentLine } from '../../core/material-issue/replenishment-create';
import { demandTotal, plannedDemand, uncoveredWorkOrders } from '../../core/material-issue/replenishment-demand';
import { replenishmentStock } from '../../core/material-issue/replenishment-stock';
import { RunLineResult, decide } from './replenishment-plan';

/** 생산일이 이 근무일 수 뒤까지인 W/O 의 출고 예정을 센다 — D-3 에 요청해 D-2 까지 생산 창고에 둔다(사용자 결정 2026-12-09). */
export const DEMAND_WORK_DAYS = 3;
const MATERIAL_WAREHOUSE = 'MATERIAL';
const ZERO = new Prisma.Decimal(0);

export type Basis = 'MANAGED' | 'DEMAND' | 'BOTH';

/** 결과 줄에 함께 남기는 계산 당시 값. */
export interface LineMeta {
  usable: Prisma.Decimal;
  basis: Basis;
  demand: Prisma.Decimal;
}

export interface RunLineRow extends LineMeta {
  itemId: bigint;
  resultCode: RunLineResult;
  requestedQty: Prisma.Decimal;
  shortageQty: Prisma.Decimal;
  requestId: bigint | null;
}

export interface Decided {
  checkedCount: number;
  /** 요청으로 가지 않은 결과 줄 — 출고 자재 창고 사용 중지 · 자재 창고 어디에도 재고 없음. */
  lines: RunLineRow[];
  requested: (ReplenishmentLine & LineMeta)[];
}

/** 같은 공장의 사용 중인 자재창고(불량 아님, 코드순) — 관리 품목이 아닌 품목의 출고 자재 창고 후보이자 채번 상한. */
export async function plantMaterialWarehouses(db: Pick<Prisma.TransactionClient, 'warehouse'>, plantId: bigint): Promise<bigint[]> {
  const rows = await db.warehouse.findMany({
    where: { plant_id: plantId, warehouse_type_code: MATERIAL_WAREHOUSE, is_active: true, is_defect: false },
    select: { warehouse_id: true },
    orderBy: { warehouse_code: 'asc' },
  });
  return rows.map((row) => row.warehouse_id);
}

/**
 * 관리 품목이 아닌 품목의 직접 요청 출고 자재 창고 — 쓸 수 있는 양(가용 − 예정)이 가장 많은 자재창고(같으면 코드순 앞).
 * 어디에도 없으면 싣지 않는다. 요청 상한과 같은 식이다(자동 보충은 가용으로 고른다 — `richest`).
 */
export async function freestMaterialWarehouses(db: Prisma.TransactionClient, plantId: bigint, itemIds: bigint[]): Promise<Map<bigint, bigint>> {
  const best = new Map<bigint, bigint>();
  if (itemIds.length === 0) return best;
  const warehouses = await plantMaterialWarehouses(db, plantId);
  const { available, planned } = await freeQty(db, warehouses, itemIds);
  for (const itemId of itemIds) {
    let most = ZERO;
    for (const warehouseId of warehouses) {
      const key = pairKey(warehouseId, itemId);
      const free = (available.get(key) ?? ZERO).minus(planned.get(key) ?? ZERO);
      if (!free.gt(most)) continue;
      most = free;
      best.set(itemId, warehouseId);
    }
  }
  return best;
}

/**
 * 관리 품목과 출고 예정 품목을 함께 판단한다. 관리 품목은 품목에 정한 출고 자재 창고에서, 아닌 품목은 재고가 가장 많은 자재창고에서
 * 채운다. (출고 자재 창고, 품목) 쌍을 먼저 잠근다 — 직접 요청도 같은 쌍을 잠그므로 판단 뒤 끼어들지 못한다(SC-004).
 */
export async function decideItems(tx: Prisma.TransactionClient, warehouseId: bigint, today: string): Promise<Decided> {
  const warehouse = await tx.warehouse.findUniqueOrThrow({ where: { warehouse_id: warehouseId }, select: { plant: { select: { plant_id: true, timezone_code: true } } } });
  const { plant_id: plantId, timezone_code: timezone } = warehouse.plant;
  const until = workDateAfter(today, await weeklyWorkingDays(tx, plantId, today), DEMAND_WORK_DAYS);
  const [managed, demand, materials] = await Promise.all([
    tx.replenishment_item.findMany({
      where: { warehouse_id: warehouseId },
      select: { item_id: true, reorder_point_qty: true, target_qty: true, source_warehouse_id: true, source_warehouse: { select: { is_active: true } } },
    }),
    plannedDemand(tx, { warehouseId, today, until, timezone }),
    plantMaterialWarehouses(tx, plantId),
  ]);
  const managedOf = new Map(managed.map((m) => [m.item_id, m]));
  const itemIds = [...new Set([...managedOf.keys(), ...demand.keys()])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const [items, materialStock] = await Promise.all([
    tx.item.findMany({ where: { item_id: { in: itemIds } }, select: { item_id: true, base_uom_id: true } }),
    availableQty(tx, materials, itemIds.filter((id) => !managedOf.has(id))),
  ]);
  const uomOf = new Map(items.map((row) => [row.item_id, row.base_uom_id]));
  const sourceOf = new Map<bigint, bigint | null>();
  for (const itemId of itemIds) {
    const rule = managedOf.get(itemId);
    sourceOf.set(itemId, rule !== undefined ? rule.source_warehouse_id : richest(materials, materialStock, itemId));
  }
  await lockPairs(tx, itemIds.flatMap((itemId) => {
    const source = sourceOf.get(itemId);
    return source == null ? [] : [{ warehouseId: source, itemId }];
  }));
  const stock = await replenishmentStock(tx, itemIds.map((itemId) => ({ warehouseId, itemId })));

  const result: Decided = { checkedCount: itemIds.length, lines: [], requested: [] };
  for (const itemId of itemIds) {
    const s = stock.get(pairKey(warehouseId, itemId));
    const rule = managedOf.get(itemId);
    const demands = demand.get(itemId) ?? [];
    const demandQty = demandTotal(demands);
    const meta: LineMeta = {
      usable: s?.usableQty ?? ZERO,
      basis: rule === undefined ? 'DEMAND' : demandQty.gt(0) ? 'BOTH' : 'MANAGED',
      demand: demandQty,
    };
    const decision = decide({
      managed: rule === undefined ? null : { reorderPointQty: rule.reorder_point_qty, targetQty: rule.target_qty, sourceActive: rule.source_warehouse.is_active },
      availableQty: s?.availableQty ?? ZERO,
      usableQty: meta.usable,
      incomingQty: s?.inProgressQty ?? ZERO,
      demandQty,
    });
    if (decision.kind === 'SKIP') result.lines.push(row(itemId, decision.result, meta, ZERO));
    if (decision.kind !== 'REQUEST') continue;
    const source = sourceOf.get(itemId);
    // 어느 자재창고에도 재고가 없다 — 요청 없이 부족으로 남기고 다음 실행 때 다시 본다.
    if (source == null) {
      result.lines.push(row(itemId, 'NO_SOURCE_STOCK', meta, decision.qty));
      continue;
    }
    const covered = (s?.availableQty ?? ZERO).plus(s?.inProgressQty ?? ZERO);
    result.requested.push({
      itemId, uomId: uomOf.get(itemId) as bigint, requestedQty: decision.qty, sourceWarehouseId: source,
      demandWorkOrderIds: uncoveredWorkOrders(demands, covered), ...meta,
    });
  }
  return result;
}

/** 가용이 가장 많은 창고(같으면 코드순 앞). 어디에도 없으면 null. */
function richest(warehouseIds: bigint[], stock: ReadonlyMap<string, Prisma.Decimal>, itemId: bigint): bigint | null {
  let best: bigint | null = null;
  let most = ZERO;
  for (const id of warehouseIds) {
    const qty = stock.get(pairKey(id, itemId)) ?? ZERO;
    if (qty.gt(most)) [best, most] = [id, qty];
  }
  return best;
}

function row(itemId: bigint, resultCode: RunLineResult, meta: LineMeta, shortage: Prisma.Decimal): RunLineRow {
  return { itemId, resultCode, ...meta, requestedQty: ZERO, shortageQty: shortage, requestId: null };
}
