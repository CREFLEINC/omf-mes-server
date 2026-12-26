import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, field } from '../../common/errors';
import { IN_PROCESS_ITEM_TYPES } from '../logistics/warehouse-handled-item-types';

/** 품목 목록 · 상세에 싣는 공장마다의 생산 창고. */
export const PRODUCTION_WAREHOUSES = {
  item_production_warehouse: {
    orderBy: { plant_id: 'asc' },
    select: { plant_id: true, warehouse_id: true, warehouse: { select: { warehouse_code: true, warehouse_name: true } } },
  },
} satisfies Prisma.itemInclude;

export interface ItemProductionWarehouseView {
  plantId: number;
  warehouseId: number;
  warehouseCode: string;
  warehouseName: string;
}

export function productionWarehouseViews(
  rows: Prisma.itemGetPayload<{ include: typeof PRODUCTION_WAREHOUSES }>['item_production_warehouse'],
): ItemProductionWarehouseView[] {
  return rows.map((row) => ({
    plantId: Number(row.plant_id),
    warehouseId: Number(row.warehouse_id),
    warehouseCode: row.warehouse.warehouse_code,
    warehouseName: row.warehouse.warehouse_name,
  }));
}

/** 품목 목록 조건 — 그 생산 창고로 정한 품목 · 그 공장에서 아직 정하지 않은 품목(정할 수 없는 반제품 · 제품은 뺀다). */
export function productionWarehouseWhere(query: { plantId?: number; productionWarehouseId?: number; productionWarehouseUnassigned?: boolean }): Prisma.itemWhereInput[] {
  const and: Prisma.itemWhereInput[] = [];
  if (query.productionWarehouseId !== undefined) and.push({ item_production_warehouse: { some: { warehouse_id: query.productionWarehouseId } } });
  if (query.productionWarehouseUnassigned === true) {
    if (query.plantId === undefined) {
      throw new ContractException(HttpStatus.BAD_REQUEST, [field('plantId', ERROR_CODE.REQUIRED, '생산 창고를 정하지 않은 품목은 공장을 골라야 볼 수 있습니다.')]);
    }
    and.push({ item_type_code: { notIn: IN_PROCESS_ITEM_TYPES }, item_production_warehouse: { none: { plant_id: query.plantId } } });
  }
  return and;
}
