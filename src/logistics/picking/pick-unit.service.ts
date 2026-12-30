import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE } from '../../common/errors';
import { loadStockUomTable } from '../../core/bom/stock-uom';
import { PRODUCED_ITEM_TYPES, itemPackageOf } from '../../core/material-issue/package-rounding';
import { siteToday } from '../../planning/routing/routing.service';
import { PrismaService } from '../../prisma/prisma.service';
import { packageOf } from '../goods-issue/issue-split';

type Tx = Prisma.TransactionClient;

/** 계약 `PickUnit`. 수량은 모두 재고 단위다. */
export interface PickUnitView {
  lotId: number;
  lotNo: string;
  itemId: number;
  uomCode: string;
  unitCode: 'CART' | 'PACKAGE' | 'NONE';
  unitQty: number | null;
  packageUomId: number | null;
  packageUomCode: string | null;
  lotPackageQty: number | null;
  itemPackageQty: number | null;
  itemPackageUomId: number | null;
  itemPackageUomCode: string | null;
  itemCartLoadQty: number | null;
}

const MATERIAL_LOT = 'MATERIAL';

const LOT_SELECT = {
  lot_id: true, lot_no: true, lot_type_code: true, uom_id: true, package_uom_id: true, qty_per_package: true,
  item: {
    select: {
      item_id: true, item_type_code: true, version_no: true, base_uom_id: true, cart_load_qty: true, uom: { select: { uom_code: true } },
      default_lot_storage_uom_id: true, default_production_lot_size: true, default_package_count: true, default_package_uom_id: true,
      pick_package_qty: true, pick_package_uom_id: true,
    },
  },
} satisfies Prisma.lotSelect;
type LotRow = Prisma.lotGetPayload<{ select: typeof LOT_SELECT }>;

@Injectable()
export class PickUnitService {
  constructor(private readonly prisma: PrismaService) {}

  async get(warehouseId: bigint, lotNo: string): Promise<{ pickUnit: PickUnitView; versionNo: number }> {
    return viewOf(this.prisma, await materialLot(this.prisma, warehouseId, lotNo));
  }
}

/** 단말 창고에 재고가 있는 자재 LOT. 이동 중 재고는 아직 이 창고에 없다. */
async function materialLot(db: Tx, warehouseId: bigint, lotNo: string): Promise<LotRow> {
  const lot = await db.lot.findFirst({
    where: { lot_no: lotNo, inventory_balance: { some: { warehouse_id: warehouseId, on_hand_qty: { gt: 0 }, inventory_status_code: { not: 'IN_TRANSIT' } } } },
    select: LOT_SELECT,
  });
  if (lot === null) throw invalid('이 창고에 없는 LOT 입니다. 라벨을 다시 확인하세요.');
  if (lot.lot_type_code !== MATERIAL_LOT || PRODUCED_ITEM_TYPES.includes(lot.item.item_type_code)) {
    throw invalid('포장 단위는 자재에만 쓸 수 있습니다.');
  }
  return lot;
}

async function viewOf(db: Tx, lot: LotRow): Promise<{ pickUnit: PickUnitView; versionNo: number }> {
  const { item } = lot;
  const stored = itemPackageOf(item, await loadStockUomTable(db, [item.item_id], siteToday()));
  const pack = packageOf(lot, stored === null ? undefined : { ...stored, stockUomId: item.base_uom_id }, item.base_uom_id);
  const used = item.cart_load_qty === null && pack !== null && !pack.size.equals(1) ? pack : null;
  const uoms = await db.uom.findMany({
    where: { uom_id: { in: [used?.uomId, stored?.packageUomId].filter((id) => id != null) } }, select: { uom_id: true, uom_code: true },
  });
  const codeOf = (id: bigint | null | undefined): string | null => uoms.find((uom) => uom.uom_id === id)?.uom_code ?? null;
  return {
    versionNo: item.version_no,
    pickUnit: {
      lotId: Number(lot.lot_id), lotNo: lot.lot_no, itemId: Number(item.item_id), uomCode: item.uom.uom_code,
      unitCode: item.cart_load_qty !== null ? 'CART' : used === null ? 'NONE' : 'PACKAGE',
      unitQty: (item.cart_load_qty ?? used?.size)?.toNumber() ?? null,
      packageUomId: used?.uomId == null ? null : Number(used.uomId), packageUomCode: codeOf(used?.uomId),
      lotPackageQty: lot.uom_id === item.base_uom_id ? lot.qty_per_package?.toNumber() ?? null : null,
      itemPackageQty: stored?.size.toNumber() ?? null,
      itemPackageUomId: stored?.packageUomId == null ? null : Number(stored.packageUomId), itemPackageUomCode: codeOf(stored?.packageUomId),
      itemCartLoadQty: item.cart_load_qty?.toNumber() ?? null,
    },
  };
}

function invalid(message: string): ContractException {
  return new ContractException(HttpStatus.BAD_REQUEST, [{ scope: 'field', field: 'lotNo', code: ERROR_CODE.INVALID, message }]);
}
