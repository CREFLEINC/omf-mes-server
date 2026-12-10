import { Prisma } from '@prisma/client';

import { WAREHOUSE_WHOLE } from '../../common/master';
import { designatableLocationWhere } from './location-verdict';

/**
 * 창고가 정해진 PDA 의 적치 대기 목록·배지 거르기(현장 지적 2026-12-11 · 사용자 결정 「지정 위치 기준」).
 * 둘 수 있는 창고 중 지정 위치가 있는 창고가 있으면 그 창고들, 없으면 둘 수 있는 창고 전부 — 단말 창고가 그 안에 있어야 싣는다.
 * 「둘 수 있는 창고」는 PDA 화면 `fitsWarehouse` 와 같은 규칙이다(사용자 지시 2026-11-23). 지정 위치에도 이 규칙을 먼저 건다 —
 * 나누지 않은 창고의 「창고 전체」는 모든 품목의 지정 위치라서, 걸지 않으면 일반·생산 창고가 모든 LOT 을 가져간다(사용자 결정 2026-12-11).
 */
export interface FitLot { itemId: bigint; itemTypeCode: string; defective: boolean }

export interface FitWarehouse {
  warehouseId: bigint; typeCode: string; isDefect: boolean;
  /** 나누지 않은 창고의 켜진 「창고 전체」 — 모든 품목의 지정 위치다(LOT 확인과 같다). */
  wholeDesignated: boolean;
}

export interface TerminalWarehouseFacts { warehouses: FitWarehouse[]; designatedByItem: Map<bigint, Set<bigint>> }

/** 품목 유형 → 들어갈 창고 유형. 그 밖의 유형(반제품·상품 …)은 정한 창고가 없어 `null` — 유형으로 거르지 않는다. */
export function warehouseTypeFor(itemTypeCode: string): string | null {
  if (itemTypeCode === 'RAW_MATERIAL' || itemTypeCode === 'SUBSIDIARY_MATERIAL') return 'MATERIAL';
  if (itemTypeCode === 'FINISHED' || itemTypeCode === 'FINISHED_GOODS') return 'PRODUCT';
  return null;
}

export function fitsWarehouse(warehouse: FitWarehouse, lot: FitLot): boolean {
  if (lot.defective) return warehouse.isDefect;
  if (warehouse.isDefect) return false;
  const expected = warehouseTypeFor(lot.itemTypeCode);
  return expected === null || warehouse.typeCode === expected;
}

export function showsOnTerminal(lot: FitLot, terminalWarehouseId: bigint, facts: TerminalWarehouseFacts): boolean {
  const fits = facts.warehouses.filter((warehouse) => fitsWarehouse(warehouse, lot));
  const held = facts.designatedByItem.get(lot.itemId);
  const designated = fits.filter((warehouse) => warehouse.wholeDesignated || held?.has(warehouse.warehouseId) === true);
  return (designated.length > 0 ? designated : fits).some((warehouse) => warehouse.warehouseId === terminalWarehouseId);
}

type Db = Pick<Prisma.TransactionClient, 'warehouse' | 'location' | 'location_item'>;

/** 공장의 활성 창고와 품목마다 지정 위치가 있는 창고 — 목록 한 번에 한 벌 읽는다. */
export async function terminalWarehouseFacts(db: Db, plantId: bigint, itemIds: readonly bigint[]): Promise<TerminalWarehouseFacts> {
  const rows = await db.warehouse.findMany({
    where: { plant_id: plantId, is_active: true }, select: { warehouse_id: true, warehouse_type_code: true, is_defect: true },
  });
  const ids = rows.map((row) => row.warehouse_id);
  const [divided, whole, held] = await Promise.all([
    db.location.groupBy({ by: ['warehouse_id'], where: { warehouse_id: { in: ids }, is_active: true, system_role_code: null } }),
    db.location.findMany({ where: { warehouse_id: { in: ids }, is_active: true, system_role_code: WAREHOUSE_WHOLE }, select: { warehouse_id: true } }),
    db.location_item.findMany({
      where: { item_id: { in: [...new Set(itemIds)] }, location: designatableLocationWhere(ids) },
      select: { item_id: true, location: { select: { warehouse_id: true } } },
    }),
  ]);
  const dividedIds = new Set(divided.map((row) => row.warehouse_id));
  const wholeIds = new Set(whole.map((row) => row.warehouse_id));
  const designatedByItem = new Map<bigint, Set<bigint>>();
  for (const row of held) {
    const set = designatedByItem.get(row.item_id) ?? new Set<bigint>();
    set.add(row.location.warehouse_id);
    designatedByItem.set(row.item_id, set);
  }
  return {
    warehouses: rows.map((row) => ({
      warehouseId: row.warehouse_id, typeCode: row.warehouse_type_code, isDefect: row.is_defect,
      wholeDesignated: !dividedIds.has(row.warehouse_id) && wholeIds.has(row.warehouse_id),
    })),
    designatedByItem,
  };
}
