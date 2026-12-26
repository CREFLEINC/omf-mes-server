import { Prisma } from '@prisma/client';

import { availableQty, pairKey } from './planned-stock';
import { chooseSources } from './source-warehouse';

/**
 * W/O 출고 요청의 출발 생산 창고(사용자 결정 2026-12-09). 생산 창고 재고와 상관없이 모든 자재에 창고를 정한다.
 *
 * ⓪ 그 공장에서 품목에 정한 생산 창고(`item_production_warehouse` · 사용자 결정 2026-12-26) — 재고 · 보관 위치 · 자재 유형보다 먼저다.
 * ① 생산 창고 D 가운데 재고가 있으면 지금 규칙(`chooseSources`).
 * ② 없으면 그 자재가 가장 많은 자재 창고의 짝 생산 창고(`warehouse.replenish_source_warehouse_id`).
 * ③ 자재 창고에도 없으면 그 자재를 보관하도록 지정된 위치(`location_item`)의 자재 창고의 짝 — 이때는 「자재 창고에도 없음」이다.
 * ④ 짝이 없거나 아무것도 못 찾으면 그 자재 유형을 담는 생산 창고(`warehouse.handled_item_type_codes` · 사용자 결정 2026-12-26).
 * 담는 창고도 없으면 D 의 코드순 첫 창고다.
 */

const MATERIAL_WAREHOUSE = 'MATERIAL';
const ZERO = new Prisma.Decimal(0);

export interface ReleaseSources {
  /** 자재 → 출발 생산 창고. 모든 자재가 들어 있다. */
  chosen: Map<bigint, bigint>;
  /** 생산 창고에도 자재 창고에도 가용 재고가 없는 자재. */
  unavailable: bigint[];
}

interface ReleaseSourceInput {
  plantId: bigint;
  warehouseIds: bigint[];
  itemIds: bigint[];
}

/** 반드시 트랜잭션 안에서 — ①이 (D, 자재) 쌍을 잠근다. `warehouseIds` 는 비어 있지 않다. */
export async function chooseReleaseSources(tx: Prisma.TransactionClient, input: ReleaseSourceInput): Promise<ReleaseSources> {
  const sources = await sourcesByStock(tx, input);
  // 정한 창고가 사용 중지됐거나 생산창고가 아니면(D 밖) 아래 규칙이 고른 창고 그대로다.
  const assigned = await tx.item_production_warehouse.findMany({
    where: { plant_id: input.plantId, item_id: { in: input.itemIds }, warehouse_id: { in: input.warehouseIds } },
    select: { item_id: true, warehouse_id: true },
  });
  for (const row of assigned) sources.chosen.set(row.item_id, row.warehouse_id);
  return sources;
}

async function sourcesByStock(tx: Prisma.TransactionClient, input: ReleaseSourceInput): Promise<ReleaseSources> {
  const own = await chooseSources(tx, { warehouseIds: input.warehouseIds, itemIds: input.itemIds });
  const chosen = new Map([...own.chosen].map(([itemId, source]) => [itemId, source.warehouseId]));
  const unavailable: bigint[] = [];
  if (own.unsourced.length === 0) return { chosen, unavailable };

  const [production, materials, items] = await Promise.all([
    tx.warehouse.findMany({
      where: { warehouse_id: { in: input.warehouseIds } },
      select: { warehouse_id: true, warehouse_code: true, replenish_source_warehouse_id: true, handled_item_type_codes: true },
      orderBy: { warehouse_code: 'asc' },
    }),
    tx.warehouse.findMany({
      where: { plant_id: input.plantId, warehouse_type_code: MATERIAL_WAREHOUSE, is_active: true, is_defect: false },
      select: { warehouse_id: true, warehouse_code: true },
      orderBy: { warehouse_code: 'asc' },
    }),
    tx.item.findMany({ where: { item_id: { in: own.unsourced } }, select: { item_id: true, item_type_code: true } }),
  ]);
  const typeOf = new Map(items.map((item) => [item.item_id, item.item_type_code]));
  const fallback = (itemId: bigint) =>
    (production.find((w) => w.handled_item_type_codes.includes(typeOf.get(itemId) ?? '')) ?? production[0]).warehouse_id;
  const pairOf = new Map(production.flatMap((w) => (w.replenish_source_warehouse_id === null ? [] : [[w.replenish_source_warehouse_id, w.warehouse_id] as const])));
  const materialIds = materials.map((w) => w.warehouse_id);
  const [available, assigned] = await Promise.all([
    availableQty(tx, materialIds, own.unsourced),
    tx.location_item.findMany({
      where: { item_id: { in: own.unsourced }, location: { is_active: true, warehouse_id: { in: materialIds } } },
      select: { item_id: true, location: { select: { warehouse_id: true } } },
      orderBy: { location_id: 'asc' },
    }),
  ]);

  for (const itemId of own.unsourced) {
    // 코드순으로 돌며 «더 많을 때만» 바꾼다 — 같은 양이면 코드가 앞선 창고다.
    let best: bigint | null = null;
    let most = ZERO;
    for (const warehouseId of materialIds) {
      const qty = available.get(pairKey(warehouseId, itemId)) ?? ZERO;
      if (qty.gt(most)) [best, most] = [warehouseId, qty];
    }
    if (best === null) {
      unavailable.push(itemId);
      const paired = assigned.find((row) => row.item_id === itemId && pairOf.has(row.location.warehouse_id));
      best = paired?.location.warehouse_id ?? null;
    }
    chosen.set(itemId, (best === null ? undefined : pairOf.get(best)) ?? fallback(itemId));
  }
  return { chosen, unavailable };
}
