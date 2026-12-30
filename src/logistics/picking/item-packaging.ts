import { Prisma } from '@prisma/client';

import { loadStockUomTable } from '../../core/bom/stock-uom';
import { materialLotDefaultsOf } from '../../core/lot/material-lot-po-plan';
import { PRODUCED_ITEM_TYPES, itemPackageOf } from '../../core/material-issue/package-rounding';
import { localDate } from '../../planning/production-plan/plan-window';

/** 품목 기준값의 봉지 · 박스 크기(재고 단위). 봉지 수량과 봉지 단위는 함께 있거나 함께 null. */
export interface ItemPackaging {
  packageQty: number | null;
  packageUomCode: string | null;
  boxQty: number | null;
}

const NO_PACKAGING: ItemPackaging = { packageQty: null, packageUomCode: null, boxQty: null };

/**
 * 품목별 봉지 · 박스 크기 — 창고 POP 이 남은 수량을 「2 BOX + 3 BAG」 으로 보인다(client#3132 · 사용자 승인 2026-12-28).
 * ⛔ 반제품 · 완제품은 비운다 — 그 LOT 기본 크기는 생산 LOT 크기라 박스가 아니다.
 * 줄의 단위가 재고 단위가 아니면 비운다 — 크기는 재고 단위라 남은 수량을 나눌 수 없다.
 */
export async function itemPackaging(
  db: Prisma.TransactionClient,
  warehouseId: bigint,
  lines: readonly { item_id: bigint; uom_id: bigint }[],
): Promise<(itemId: bigint) => ItemPackaging> {
  const items = await db.item.findMany({
    where: {
      item_id: { in: [...new Set(lines.map((line) => line.item_id))] },
      OR: [{ default_production_lot_size: { gt: 0 } }, { pick_package_qty: { gt: 0 } }], item_type_code: { notIn: PRODUCED_ITEM_TYPES },
    },
    select: {
      item_id: true, base_uom_id: true, default_lot_storage_uom_id: true, default_production_lot_size: true, default_package_count: true,
      default_package_uom_id: true, pick_package_qty: true, pick_package_uom_id: true,
      default_package_uom: { select: { uom_code: true } }, pick_package_uom: { select: { uom_code: true } },
    },
  });
  const packaging = new Map<bigint, ItemPackaging>();
  if (items.length > 0) {
    const { plant } = await db.warehouse.findUniqueOrThrow({
      where: { warehouse_id: warehouseId }, select: { plant: { select: { timezone_code: true } } },
    });
    const table = await loadStockUomTable(db, items.map((item) => item.item_id), localDate(new Date(), plant.timezone_code));
    for (const item of items) {
      if (lines.some((line) => line.item_id === item.item_id && line.uom_id !== item.base_uom_id)) continue;
      const box = materialLotDefaultsOf(item, table);
      const pack = itemPackageOf(item, table);
      const uom = pack?.packageUomId === item.default_package_uom_id ? item.default_package_uom : item.pick_package_uom;
      packaging.set(item.item_id, {
        packageQty: pack?.size.toNumber() ?? null, packageUomCode: pack === null ? null : (uom?.uom_code ?? null),
        boxQty: box.status === 'OK' ? box.defaults.lotQty.toNumber() : null,
      });
    }
  }
  return (itemId) => packaging.get(itemId) ?? NO_PACKAGING;
}
