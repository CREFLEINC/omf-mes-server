import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, ErrorItem, field } from '../../common/errors';
import { PRODUCTION_WAREHOUSE } from '../../core/material-issue/production-warehouse';
import { IN_PROCESS_ITEM_TYPES } from '../logistics/warehouse-handled-item-types';

export interface ItemProductionWarehouseAssign {
  plantId: number;
  /** null 이면 지정을 푼다. */
  warehouseId: number | null;
  itemIds: number[];
}

export interface ItemProductionWarehouseAssigned {
  plantId: number;
  warehouseId: number | null;
  /** 값이 실제로 바뀐 품목 수. */
  changedCount: number;
}

/**
 * 품목의 생산 창고(사용자 결정 2026-12-26) — 공장 · 품목마다 하나. W/O 배포가 재고보다 먼저 따른다(`release-source.ts`).
 * 한 품목이라도 잘못되면 아무것도 저장하지 않는다. 버전 대조는 없다 — 여러 품목을 한 값으로 덮는 저장이라 나중에 누른 쪽이 이긴다.
 */
@Injectable()
export class ItemProductionWarehouseService {
  async assign(tx: Prisma.TransactionClient, input: ItemProductionWarehouseAssign, appUserId: number | undefined): Promise<ItemProductionWarehouseAssigned> {
    await assertAssignable(tx, input);
    // 순서를 맞춰 넣는다 — 겹치는 품목을 두 사람이 거꾸로 잠그면 서로 기다린다.
    const itemIds = input.itemIds.map(BigInt).sort((a, b) => (a < b ? -1 : 1));
    const changedCount = input.warehouseId === null
      ? (await tx.item_production_warehouse.deleteMany({ where: { plant_id: input.plantId, item_id: { in: itemIds } } })).count
      : await tx.$executeRaw`
          INSERT INTO mdm.item_production_warehouse AS ipw (plant_id, item_id, warehouse_id, created_by, updated_by)
          SELECT ${input.plantId}::bigint, item_id, ${input.warehouseId}::bigint, ${appUserId ?? null}::bigint, ${appUserId ?? null}::bigint
            FROM unnest(${itemIds}::bigint[]) WITH ORDINALITY AS t (item_id, n) ORDER BY n
          ON CONFLICT (plant_id, item_id) DO UPDATE SET warehouse_id = EXCLUDED.warehouse_id, updated_by = EXCLUDED.updated_by
           WHERE ipw.warehouse_id <> EXCLUDED.warehouse_id`;
    return { plantId: input.plantId, warehouseId: input.warehouseId, changedCount };
  }
}

async function assertAssignable(tx: Prisma.TransactionClient, input: ItemProductionWarehouseAssign): Promise<void> {
  const [plant, warehouse, items] = await Promise.all([
    tx.plant.findUnique({ where: { plant_id: input.plantId }, select: { plant_id: true } }),
    input.warehouseId === null ? null : tx.warehouse.findFirst({
      where: { warehouse_id: input.warehouseId, plant_id: input.plantId, warehouse_type_code: PRODUCTION_WAREHOUSE, is_active: true },
      select: { warehouse_id: true },
    }),
    tx.item.findMany({ where: { item_id: { in: input.itemIds } }, select: { item_id: true, item_code: true, item_type_code: true } }),
  ]);
  const errors: ErrorItem[] = [];
  if (plant === null) errors.push(field('plantId', ERROR_CODE.INVALID, '없는 공장입니다.'));
  else if (input.warehouseId !== null && warehouse === null) {
    errors.push(field('warehouseId', ERROR_CODE.INVALID, '이 공장에서 사용 중인 생산창고가 아닙니다.'));
  }
  const itemOf = new Map(items.map((item) => [Number(item.item_id), item]));
  for (const [index, itemId] of input.itemIds.entries()) {
    const item = itemOf.get(itemId);
    if (item === undefined) errors.push(field(`itemIds[${index}]`, ERROR_CODE.INVALID, '없는 품목입니다.'));
    else if (IN_PROCESS_ITEM_TYPES.includes(item.item_type_code)) {
      errors.push(field(`itemIds[${index}]`, ERROR_CODE.INVALID, `${item.item_code} 은(는) 반제품 · 제품이라 생산 창고를 정하지 않습니다.`));
    }
  }
  if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
}
