import { Prisma } from '@prisma/client';

import { weeklyWorkingDays } from '../../app/policy/working-days';
import { workDateAfter } from '../../core/calendar/issue-work-date';
import { availableQty, lockPairs, pairKey, plannedLines } from '../../core/material-issue/planned-stock';
import { ReplenishmentLine } from '../../core/material-issue/replenishment-create';
import { WorkOrderDemand, demandTotal, plannedDemand, uncoveredWorkOrders } from '../../core/material-issue/replenishment-demand';
import { replenishmentStock } from '../../core/material-issue/replenishment-stock';
import { ReadinessLine, readinessLines } from '../material-readiness/readiness-allocation';
import { RunLineResult, decide } from './replenishment-plan';
import { defaultSources, most, plantMaterialWarehouses } from '../../core/material-issue/replenishment-source';

/** 생산일이 이 근무일 수 뒤까지인 W/O 의 출고 예정을 센다 — D-3 에 요청해 D-2 까지 생산 창고에 둔다(사용자 결정 2026-12-09). */
export const DEMAND_WORK_DAYS = 3;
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

/**
 * 관리 품목과 출고 예정 품목을 함께 판단한다. 출고 자재 창고는 관리 품목에 정한 창고 → 생산 창고의 기본 자재 창고 →
 * (기본이 없으면) 재고가 가장 많은 자재창고다(`replenishment-source.ts`). (출고 자재 창고, 품목) 쌍을 먼저 잠근다 — 직접 요청도 같은 쌍을 잠그므로 판단 뒤 끼어들지 못한다(SC-004).
 */
export async function decideItems(tx: Prisma.TransactionClient, warehouseId: bigint, today: string): Promise<Decided> {
  const warehouse = await tx.warehouse.findUniqueOrThrow({ where: { warehouse_id: warehouseId }, select: { plant: { select: { plant_id: true, timezone_code: true } } } });
  const { plant_id: plantId, timezone_code: timezone } = warehouse.plant;
  const days = await weeklyWorkingDays(tx, plantId, today);
  const until = workDateAfter(today, days, DEMAND_WORK_DAYS);
  const [managed, demand, materials, defaults] = await Promise.all([
    tx.replenishment_item.findMany({
      where: { warehouse_id: warehouseId },
      select: { item_id: true, reorder_point_qty: true, target_qty: true, source_warehouse_id: true, source_warehouse: { select: { is_active: true } } },
    }),
    plannedDemand(tx, { warehouseId, today, until, timezone }),
    plantMaterialWarehouses(tx, plantId),
    defaultSources(tx, [warehouseId]),
  ]);
  const managedOf = new Map(managed.map((m) => [m.item_id, m]));
  const base = defaults.get(warehouseId)?.warehouseId;
  const itemIds = [...new Set([...managedOf.keys(), ...demand.keys()])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const [items, materialStock] = await Promise.all([
    tx.item.findMany({ where: { item_id: { in: itemIds } }, select: { item_id: true, base_uom_id: true } }),
    availableQty(tx, base === undefined ? materials : [], itemIds.filter((id) => !managedOf.has(id))),
  ]);
  const uomOf = new Map(items.map((row) => [row.item_id, row.base_uom_id]));
  const sourceOf = new Map<bigint, bigint | undefined>();
  for (const itemId of itemIds) {
    sourceOf.set(itemId, managedOf.get(itemId)?.source_warehouse_id ?? base ?? most(materials, (id) => materialStock.get(pairKey(id, itemId)) ?? ZERO));
  }
  await lockPairs(tx, itemIds.flatMap((itemId) => {
    const source = sourceOf.get(itemId);
    return source === undefined ? [] : [{ warehouseId: source, itemId }];
  }));
  const [stock, readiness, planned] = await Promise.all([
    replenishmentStock(tx, itemIds.map((itemId) => ({ warehouseId, itemId }))),
    readinessLines(tx, { plantId, timezone, days }, { productionWarehouseId: warehouseId, itemIds }),
    plannedLines(tx, { warehouseIds: [warehouseId], itemIds }),
  ]);
  const plannedOf = new Map(planned.map((line) => [line.requestLineId, line.plannedQty]));

  const result: Decided = { checkedCount: itemIds.length, lines: [], requested: [] };
  for (const itemId of itemIds) {
    const s = stock.get(pairKey(warehouseId, itemId));
    const rule = managedOf.get(itemId);
    const onLine = coveredOnLine(readiness.filter((line) => line.itemId === itemId), plannedOf);
    const demands = withoutCovered(demand.get(itemId) ?? [], onLine);
    const demandQty = demandTotal(demands);
    const meta: LineMeta = {
      usable: [...onLine.values()].reduce((sum, qty) => sum.plus(qty), s?.usableQty ?? ZERO),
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
    // 기본 자재 창고가 없고 어느 자재창고에도 재고가 없다 — 요청 없이 부족으로 남기고 다음 실행 때 다시 본다.
    if (source === undefined) {
      result.lines.push(row(itemId, 'NO_SOURCE_STOCK', meta, decision.qty));
      continue;
    }
    const covered = (s?.availableQty ?? ZERO).plus(s?.inProgressQty ?? ZERO);
    result.requested.push({
      itemId, uomId: uomOf.get(itemId) as bigint, requestedQty: decision.qty, demandQty: decision.demandQty, sourceWarehouseId: source,
      demandWorkOrderIds: uncoveredWorkOrders(demands, covered), ...meta,
    });
  }
  return result;
}

function row(itemId: bigint, resultCode: RunLineResult, meta: LineMeta, shortage: Prisma.Decimal): RunLineRow {
  return { itemId, resultCode, ...meta, requestedQty: ZERO, shortageQty: shortage, requestId: null };
}

/**
 * W/O 마다 라인에 남을 양이 덮는 몫 — 창고에서 나갈 것이 아니라 출고 예정에서 뺀다(사용자 결정 2026-12-28).
 * 이관 예정은 출고 예정이 이미 뺐으므로 다시 빼지 않고, 그 봉지가 보류돼 못 쓰면 음수로 되돌린다.
 */
function coveredOnLine(lines: readonly ReadinessLine[], plannedOf: ReadonlyMap<bigint, Prisma.Decimal>): Map<bigint, Prisma.Decimal> {
  const covered = new Map<bigint, Prisma.Decimal>();
  for (const line of lines) {
    const planned = plannedOf.get(line.requestLineId);
    if (planned === undefined) continue;
    covered.set(line.workOrderId, (covered.get(line.workOrderId) ?? ZERO).plus(planned).minus(line.requiredQty).plus(line.lineLeftoverQty));
  }
  return covered;
}

function withoutCovered(demands: readonly WorkOrderDemand[], covered: ReadonlyMap<bigint, Prisma.Decimal>): WorkOrderDemand[] {
  const left = new Map(covered);
  return demands.flatMap((demand) => {
    const take = Prisma.Decimal.min(left.get(demand.workOrderId) ?? ZERO, demand.qty);
    left.set(demand.workOrderId, (left.get(demand.workOrderId) ?? ZERO).minus(take));
    const qty = demand.qty.minus(take);
    return qty.gt(0) ? [{ ...demand, qty }] : [];
  });
}
