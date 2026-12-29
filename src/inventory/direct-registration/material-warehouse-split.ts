import { Prisma } from '@prisma/client';

import { loadStockUomTable, type StockUomTable } from '../../core/bom/stock-uom';
import { materialLotDefaultsOf, packageSizeOf, packagingOf } from '../../core/lot/material-lot-po-plan';
import type { LotPiece } from './bag-lots';

/** 자재창고(유형 MATERIAL)의 자재 LOT 은 입하처럼 품목의 기준 LOT 크기로 나눈다(사용자 결정 2026-12-21). */
export const MATERIAL_WAREHOUSE = 'MATERIAL';

export interface ItemSplitFacts {
  item_id: bigint;
  default_lot_storage_uom_id: bigint | null;
  default_production_lot_size: Prisma.Decimal | null;
  default_package_count: number | null;
  default_package_uom_id: bigint | null;
}

export const ITEM_SPLIT_SELECT = {
  item_id: true, default_lot_storage_uom_id: true, default_production_lot_size: true,
  default_package_count: true, default_package_uom_id: true,
} as const;

export const splitsByLotSize = (lotTypeCode: string, warehouseTypeCode: string | null): boolean =>
  lotTypeCode === 'MATERIAL' && warehouseTypeCode === MATERIAL_WAREHOUSE;

type Reader = Parameters<typeof loadStockUomTable>[0];

export async function splitTableOf(db: Reader, itemIds: readonly bigint[], onDate: string): Promise<StockUomTable> {
  return loadStockUomTable(db, [...itemIds], onDate);
}

/**
 * 기준 크기 LOT 여럿과 나머지 LOT 하나(올리지 않는다) — 입하 LOT 계획(`planMaterialLotShares`)과 같은 모양이고 LOT 마다 품목의
 * 포장 기본값을 단다. 기준 크기 · 환산이 없는 품목은 `null`(나누지 않고 줄 그대로 LOT 하나).
 */
export function splitPiecesOf(qty: Prisma.Decimal, item: ItemSplitFacts, table: StockUomTable): LotPiece[] | null {
  const found = materialLotDefaultsOf(item, table);
  if (found.status !== 'OK') return null;
  const { lotQty, packageCount } = found.defaults;
  const packSize = item.default_package_uom_id === null ? null : packageSizeOf(found.defaults);
  const packageUomId = item.default_package_uom_id;
  const pieceOf = (pieceQty: Prisma.Decimal, count: number | null, perPackage: Prisma.Decimal | null): LotPiece =>
    ({ qty: pieceQty, packageUomId: perPackage === null ? null : packageUomId, packageCount: perPackage === null ? null : count, qtyPerPackage: perPackage });
  const full = qty.dividedToIntegerBy(lotQty).toNumber();
  const pieces = Array.from({ length: full }, () => pieceOf(lotQty, packageCount, packSize));
  const rest = qty.minus(lotQty.times(full));
  if (rest.greaterThan(0)) {
    const pack = packagingOf(rest, packSize);
    pieces.push(pieceOf(rest, pack?.count ?? null, pack?.qtyPerPackage ?? null));
  }
  return pieces;
}
