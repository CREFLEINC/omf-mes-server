import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, field, one } from '../../common/errors';
import type { InventoryCountLineUpsert } from './inventory-count-update.service';

function allowedTypes(warehouse: { warehouse_type_code: string; handled_item_type_codes: string[] }) {
  if (warehouse.handled_item_type_codes.length > 0) return warehouse.handled_item_type_codes;
  switch (warehouse.warehouse_type_code) {
    case 'MATERIAL':
    case 'PRODUCTION':
      return ['RAW_MATERIAL', 'SUBSIDIARY_MATERIAL'];
    case 'PRODUCT':
      return ['FINISHED', 'MERCHANDISE'];
    default:
      return null;
  }
}

export async function assertNewCountLots(
  tx: Prisma.TransactionClient,
  count: { inventory_count_id: bigint; warehouse_id: bigint },
  lines: InventoryCountLineUpsert[],
  existing: { lot_id: bigint | null }[],
  lots: Map<number, { lot_id: bigint; lifecycle_status_code: string | null }>,
  itemTypes: Map<number, string>,
): Promise<void> {
  // 저장은 한 위치씩 하지만 계획에 있던 LOT인지는 실사 전체에서 판단한다.
  const candidates = new Set(lines.flatMap(line => line.lotId == null ? [] : [BigInt(line.lotId)]));
  for (const row of existing) if (row.lot_id !== null) candidates.delete(row.lot_id);
  if (!candidates.size) return;
  const planned = await tx.inventory_count_line.findMany({
    where: { inventory_count_id: count.inventory_count_id, lot_id: { in: [...candidates] } },
    select: { lot_id: true },
  });
  for (const row of planned) if (row.lot_id !== null) candidates.delete(row.lot_id);
  if (!candidates.size) return;

  const [warehouse, balances] = await Promise.all([
    tx.warehouse.findUniqueOrThrow({
      where: { warehouse_id: count.warehouse_id },
      select: { warehouse_type_code: true, handled_item_type_codes: true },
    }),
    tx.inventory_balance.findMany({
      where: { lot_id: { in: [...candidates] }, on_hand_qty: { gt: 0 } },
      select: { lot_id: true, warehouse_id: true },
    }),
  ]);
  const allowed = allowedTypes(warehouse);
  const stock = new Map<bigint, Set<bigint>>();
  for (const { lot_id, warehouse_id } of balances) {
    if (lot_id === null) continue;
    const ids = stock.get(lot_id) ?? new Set<bigint>();
    ids.add(warehouse_id);
    stock.set(lot_id, ids);
  }

  for (const [index, line] of lines.entries()) {
    if (line.lotId == null) continue;
    const lot = lots.get(line.lotId);
    if (!lot || !candidates.has(lot.lot_id)) continue;
    const name = `lines.${index}.lotId`;
    if (lot.lifecycle_status_code === 'WAITING') {
      throw one(field(name, ERROR_CODE.LOT_WAITING, '대기 중인 LOT은 실사에 추가할 수 없습니다.'));
    }
    if (lot.lifecycle_status_code === 'VOIDED') {
      throw one(field(name, ERROR_CODE.LOT_VOIDED, '폐번된 LOT은 실사에 추가할 수 없습니다.'));
    }
    const itemType = itemTypes.get(line.itemId);
    if (allowed && (itemType === undefined || !allowed.includes(itemType))) {
      throw one(field(name, ERROR_CODE.ITEM_TYPE_NOT_ALLOWED, '실사 창고에서 취급하지 않는 품목 유형입니다.'));
    }
    const ids = stock.get(lot.lot_id);
    const otherWarehouseIds = [...(ids ?? [])].filter(id => id !== count.warehouse_id).map(Number).sort((a, b) => a - b);
    if (otherWarehouseIds.length) {
      throw new ContractException(HttpStatus.BAD_REQUEST, [
        field(name, ERROR_CODE.LOT_IN_OTHER_WAREHOUSE, '다른 창고에 재고가 있는 LOT입니다.'),
      ], { otherWarehouseIds });
    }
    if (!ids) throw one(field(name, ERROR_CODE.LOT_NO_STOCK, '재고가 없는 LOT입니다.'));
  }
}
