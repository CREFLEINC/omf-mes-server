import { Prisma } from '@prisma/client';

import { loadStockUomTable, type StockUomTable } from '../../core/bom/stock-uom';
import { materialLotDefaultsOf, packageSizeOf, packagingOf } from '../../core/lot/material-lot-po-plan';
import type { LotPiece } from './bag-lots';

/** 자재창고(유형 MATERIAL)의 자재 줄은 LOT 하나에 박스 수를 적는다. 박스마다 번호를 매기는 품목만 박스마다 나눈다(사용자 결정 2026-12-29). */
export const MATERIAL_WAREHOUSE = 'MATERIAL';

export interface ItemSplitFacts {
  item_id: bigint;
  default_lot_storage_uom_id: bigint | null;
  default_production_lot_size: Prisma.Decimal | null;
  default_package_count: number | null;
  default_package_uom_id: bigint | null;
  box_numbered: boolean;
}

export const ITEM_SPLIT_SELECT = {
  item_id: true, default_lot_storage_uom_id: true, default_production_lot_size: true,
  default_package_count: true, default_package_uom_id: true, box_numbered: true,
} as const;

export const splitsByLotSize = (lotTypeCode: string, warehouseTypeCode: string | null): boolean =>
  lotTypeCode === 'MATERIAL' && warehouseTypeCode === MATERIAL_WAREHOUSE;

type Reader = Parameters<typeof loadStockUomTable>[0];

export async function splitTableOf(db: Reader, itemIds: readonly bigint[], onDate: string): Promise<StockUomTable> {
  return loadStockUomTable(db, [...itemIds], onDate);
}

/**
 * 박스당 수량 = 품목의 기준 LOT 크기(재고 단위). 마지막 박스는 덜 찰 수 있다. 소포장으로 나누어떨어지지 않는 수량은 포장을 비운다 —
 * 출고 분할이 품목의 소포장 크기를 대신 쓴다(`bagOf`). 기준 크기 · 환산이 없는 품목은 `null`(줄 그대로 LOT 하나).
 */
export function splitPiecesOf(qty: Prisma.Decimal, item: ItemSplitFacts, table: StockUomTable): LotPiece[] | null {
  const found = materialLotDefaultsOf(item, table);
  if (found.status !== 'OK') return null;
  const qtyPerBox = found.defaults.lotQty;
  const packSize = item.default_package_uom_id === null ? null : packageSizeOf(found.defaults);
  const pieceOf = (pieceQty: Prisma.Decimal): LotPiece => {
    const pack = packagingOf(pieceQty, packSize);
    return {
      qty: pieceQty, packageUomId: pack === null ? null : item.default_package_uom_id, packageCount: pack?.count ?? null,
      qtyPerPackage: pack?.qtyPerPackage ?? null, boxCount: pieceQty.dividedBy(qtyPerBox).ceil().toNumber(), qtyPerBox,
    };
  };
  if (!item.box_numbered) return [pieceOf(qty)];
  const full = qty.dividedToIntegerBy(qtyPerBox).toNumber();
  const rest = qty.minus(qtyPerBox.times(full));
  return [...Array.from({ length: full }, () => pieceOf(qtyPerBox)), ...(rest.greaterThan(0) ? [pieceOf(rest)] : [])];
}
