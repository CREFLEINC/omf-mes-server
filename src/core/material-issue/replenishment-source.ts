import { Prisma } from '@prisma/client';

import { freeQty, pairKey } from './planned-stock';

/**
 * 생산 창고 보충 요청의 출고 자재 창고 고르기 — ① 관리 품목에 정한 창고 ② 생산 창고의 기본 자재 창고
 * (`warehouse.replenish_source_warehouse_id`) ③ 기본이 비었거나 쓸 수 없는 창고면 재고가 가장 많은 자재창고.
 * 기본이 있으면 거기에 재고가 없어도 다른 창고에서 자동으로 가져오지 않는다 — 다른 자재창고는 용도(고객 · A/S)가 다르다.
 * 사람이 직접 요청에서 고르는 것은 된다(사용자 결정 2026-12-26).
 */

const MATERIAL_WAREHOUSE = 'MATERIAL';
const ZERO = new Prisma.Decimal(0);

export interface DefaultSource {
  warehouseId: bigint;
  code: string;
}

/** 같은 공장의 사용 중인 자재창고(불량 아님, 코드순) — 기본 자재 창고가 없을 때의 후보이자 채번 상한. */
export async function plantMaterialWarehouses(db: Pick<Prisma.TransactionClient, 'warehouse'>, plantId: bigint): Promise<bigint[]> {
  const rows = await db.warehouse.findMany({
    where: { plant_id: plantId, warehouse_type_code: MATERIAL_WAREHOUSE, is_active: true, is_defect: false },
    select: { warehouse_id: true },
    orderBy: { warehouse_code: 'asc' },
  });
  return rows.map((row) => row.warehouse_id);
}

/** 생산 창고 → 기본 자재 창고. 저장한 뒤 사용 중지 · 불량창고 · 다른 유형이 된 창고는 싣지 않는다. */
export async function defaultSources(db: Pick<Prisma.TransactionClient, 'warehouse'>, warehouseIds: bigint[]): Promise<Map<bigint, DefaultSource>> {
  const rows = await db.warehouse.findMany({
    where: { warehouse_id: { in: warehouseIds }, replenish_source_warehouse: { is: { warehouse_type_code: MATERIAL_WAREHOUSE, is_active: true, is_defect: false } } },
    select: { warehouse_id: true, plant_id: true, replenish_source_warehouse: { select: { warehouse_id: true, warehouse_code: true, plant_id: true } } },
  });
  return new Map(rows.flatMap((row) => {
    const source = row.replenish_source_warehouse;
    return source === null || source.plant_id !== row.plant_id ? [] : [[row.warehouse_id, { warehouseId: source.warehouse_id, code: source.warehouse_code }] as const];
  }));
}

/** (생산 창고, 품목) → 관리 품목에 정한 출고 자재 창고. 열쇠는 pairKey. */
async function managedSources(db: Prisma.TransactionClient, warehouseIds: bigint[], itemIds: bigint[]): Promise<Map<string, bigint>> {
  const rows = await db.replenishment_item.findMany({
    where: { warehouse_id: { in: warehouseIds }, item_id: { in: itemIds } },
    select: { warehouse_id: true, item_id: true, source_warehouse_id: true },
  });
  return new Map(rows.map((row) => [pairKey(row.warehouse_id, row.item_id), row.source_warehouse_id]));
}

export interface RequestSource {
  /** 보낼 자재 창고. 보낼 재고가 있는 창고가 없으면 비운다. */
  warehouseId?: bigint;
  /** W/O 부족분을 보낼 자재 창고 — 재고가 없으면 생산 창고의 기본 자재 창고다(사용자 결정 2026-12-26). 기본도 없으면 비운다. */
  demandWarehouseId?: bigint;
  /** 비었을 때의 거절 문구. */
  message: string;
}

/**
 * 배포 때 요청 · 자재 준비 · 직접 요청이 (생산 창고, 품목)마다 고르는 출고 자재 창고. 재고는 쓸 수 있는 양(가용 − 예정)으로 본다 —
 * 요청 상한과 같은 식이다(자동 보충은 `decideItems` 가 가용으로 고른다). 관리 품목은 재고가 없어도 그 창고다.
 */
export async function requestSources(
  db: Prisma.TransactionClient, plantId: bigint, warehouseIds: bigint[], itemIds: bigint[],
): Promise<(warehouseId: bigint, itemId: bigint) => RequestSource> {
  const [managedOf, defaults, materials] = await Promise.all([
    managedSources(db, warehouseIds, itemIds),
    defaultSources(db, warehouseIds),
    plantMaterialWarehouses(db, plantId),
  ]);
  const { available, planned } = await freeQty(db, materials, itemIds);
  const free = (warehouseId: bigint, itemId: bigint) => {
    const key = pairKey(warehouseId, itemId);
    return (available.get(key) ?? ZERO).minus(planned.get(key) ?? ZERO);
  };
  return (warehouseId, itemId) => {
    const base = defaults.get(warehouseId);
    const message = base === undefined
      ? '어느 자재 창고에도 보낼 수 있는 재고가 없습니다.'
      : `기본 자재 창고 ${base.code} 에 보낼 수 있는 재고가 없습니다. 다른 창고에서 보내려면 직접 요청에서 출고 자재 창고를 고르세요.`;
    const source = managedOf.get(pairKey(warehouseId, itemId)) ?? most(base === undefined ? materials : [base.warehouseId], (id) => free(id, itemId));
    return { warehouseId: source, demandWarehouseId: source ?? base?.warehouseId, message };
  };
}

/** 자재 창고 하나의 여유(가용 − 예정). `key` 는 pairKey(자재 창고, 품목) — 생산 창고 여럿이 같은 재고를 가리킨다. */
export interface MaterialStock {
  key: string;
  qty: Prisma.Decimal;
}

/**
 * (생산 창고, 품목)마다 보충 요청을 보낼 수 있는 자재 창고의 여유 — 준비 상태 · 부족 계산이 요청이 가지 않는 창고의 재고로 덮지 않게
 * `requestSources` 와 같은 순서로 고른다. 기본이 없으면 공장 자재창고 모두(많은 곳부터). 여유가 없는 창고는 싣지 않는다.
 */
export async function materialStocks(
  db: Prisma.TransactionClient, pairs: readonly { plantId: bigint; warehouseId: bigint; itemId: bigint }[],
): Promise<Map<string, MaterialStock[]>> {
  const warehouseIds = [...new Set(pairs.map((pair) => pair.warehouseId))];
  const itemIds = [...new Set(pairs.map((pair) => pair.itemId))];
  const plantIds = [...new Set(pairs.map((pair) => pair.plantId))];
  const [managed, defaults, plants] = await Promise.all([
    managedSources(db, warehouseIds, itemIds),
    defaultSources(db, warehouseIds),
    Promise.all(plantIds.map(async (plantId) => [plantId, await plantMaterialWarehouses(db, plantId)] as const)),
  ]);
  const materialsOf = new Map(plants);
  const { available, planned } = await freeQty(db, plants.flatMap(([, ids]) => ids), itemIds);
  return new Map(pairs.map(({ plantId, warehouseId, itemId }) => {
    const source = managed.get(pairKey(warehouseId, itemId)) ?? defaults.get(warehouseId)?.warehouseId;
    const stocks = (materialsOf.get(plantId) ?? [])
      .filter((id) => source === undefined || id === source)
      .map((id) => pairKey(id, itemId))
      .map((key) => ({ key, qty: (available.get(key) ?? ZERO).minus(planned.get(key) ?? ZERO) }))
      .filter((stock) => stock.qty.gt(0))
      .sort((a, b) => b.qty.comparedTo(a.qty));
    return [pairKey(warehouseId, itemId), stocks];
  }));
}

/** 자재 창고 여유에서 `qty` 까지 덜어 낸 양. `used` 에 쓴 양을 쌓아 같은 재고를 두 번 쓰지 않는다. */
export function takeMaterial(used: Map<string, Prisma.Decimal>, stocks: readonly MaterialStock[], qty: Prisma.Decimal): Prisma.Decimal {
  let rest = qty;
  for (const { key, qty: free } of stocks) {
    const spent = used.get(key) ?? ZERO;
    const take = Prisma.Decimal.min(rest, free.minus(spent));
    used.set(key, spent.plus(take));
    rest = rest.minus(take);
  }
  return qty.minus(rest);
}

/** 양이 가장 많은 창고(같으면 앞). 모두 0 이하면 undefined. */
export function most(warehouseIds: bigint[], qtyOf: (warehouseId: bigint) => Prisma.Decimal): bigint | undefined {
  let best: bigint | undefined;
  let bestQty = ZERO;
  for (const id of warehouseIds) {
    const qty = qtyOf(id);
    if (qty.gt(bestQty)) [best, bestQty] = [id, qty];
  }
  return best;
}
