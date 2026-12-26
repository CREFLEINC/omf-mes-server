import { Prisma } from '@prisma/client';

import { PRODUCTION_WAREHOUSE } from '../../core/material-issue/production-warehouse';
import { IN_PROCESS_ITEM_TYPES } from '../logistics/warehouse-handled-item-types';

type Db = Pick<Prisma.TransactionClient, 'plant' | 'warehouse' | 'uom' | 'item' | 'item_production_warehouse'>;

export interface FillInput {
  plantCode: string;
  /** 재고 단위가 이 단위인 자재는 `matchedWarehouseCode`, 나머지는 `otherWarehouseCode` 로 정한다. */
  uomCode: string;
  matchedWarehouseCode: string;
  otherWarehouseCode: string;
}

export interface FillGroup {
  warehouseId: bigint;
  warehouseCode: string;
  items: { itemId: bigint; itemCode: string }[];
}

export interface FillPlan {
  plantId: bigint;
  /** 이미 정한 자재 수 — 건드리지 않는다. */
  alreadyAssigned: number;
  groups: FillGroup[];
}

/**
 * 품목의 생산 창고 처음 채우기(사용자 결정 2026-12-26) — 그 공장의 확정 BOM 에 든 자재 가운데 아직 정하지 않은 것만 정한다.
 * 반제품 · 제품은 생산 창고 요청에 담지 않으므로 뺀다.
 */
export async function planProductionWarehouseFill(db: Db, input: FillInput): Promise<FillPlan> {
  const plant = await db.plant.findFirst({ where: { plant_code: input.plantCode }, select: { plant_id: true } });
  if (plant === null) throw new Error(`없는 공장입니다: ${input.plantCode}`);
  if ((await db.uom.count({ where: { uom_code: input.uomCode } })) === 0) throw new Error(`없는 단위입니다: ${input.uomCode}`);
  const matched = await warehouseOf(db, plant.plant_id, input.matchedWarehouseCode);
  const other = await warehouseOf(db, plant.plant_id, input.otherWarehouseCode);
  const items = await db.item.findMany({
    where: {
      item_type_code: { notIn: IN_PROCESS_ITEM_TYPES },
      bom_component: { some: { bom: { plant_id: plant.plant_id, status_code: 'CONFIRMED' } } },
    },
    select: { item_id: true, item_code: true, uom: { select: { uom_code: true } }, item_production_warehouse: { where: { plant_id: plant.plant_id }, select: { item_id: true } } },
    orderBy: { item_code: 'asc' },
  });
  const open = items.filter((item) => item.item_production_warehouse.length === 0);
  const group = (warehouse: { warehouse_id: bigint; warehouse_code: string }, isMatched: boolean): FillGroup => ({
    warehouseId: warehouse.warehouse_id,
    warehouseCode: warehouse.warehouse_code,
    items: open.filter((item) => (item.uom.uom_code === input.uomCode) === isMatched).map((item) => ({ itemId: item.item_id, itemCode: item.item_code })),
  });
  return { plantId: plant.plant_id, alreadyAssigned: items.length - open.length, groups: [group(matched, true), group(other, false)] };
}

/** 저장한 수를 돌려준다 — 그사이 사람이 정한 품목은 덮지 않는다. */
export async function applyProductionWarehouseFill(db: Db, plan: FillPlan): Promise<number> {
  const { count } = await db.item_production_warehouse.createMany({
    data: plan.groups.flatMap((group) => group.items.map((item) => ({ plant_id: plan.plantId, item_id: item.itemId, warehouse_id: group.warehouseId }))),
    skipDuplicates: true,
  });
  return count;
}

async function warehouseOf(db: Db, plantId: bigint, code: string) {
  const row = await db.warehouse.findFirst({
    where: { plant_id: plantId, warehouse_code: code, warehouse_type_code: PRODUCTION_WAREHOUSE, is_active: true },
    select: { warehouse_id: true, warehouse_code: true },
  });
  if (row === null) throw new Error(`이 공장에서 사용 중인 생산창고가 아닙니다: ${code}`);
  return row;
}
