import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { recordTerminalWorkerAudits } from '../../audit/terminal-worker-audit';
import { ContractException, ERROR_CODE } from '../../common/errors';
import { assertUpdated } from '../../common/optimistic-lock';
import { loadStockUomTable } from '../../core/bom/stock-uom';
import { materialLotDefaultsOf } from '../../core/lot/material-lot-po-plan';
import { PRODUCED_ITEM_TYPES, itemPackageOf } from '../../core/material-issue/package-rounding';
import { siteToday } from '../../planning/routing/routing.service';
import { PrismaService } from '../../prisma/prisma.service';
import { packageOf } from '../goods-issue/issue-split';
import type { LogisticsWriteActor } from '../logistics-write-actor';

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

export interface PickUnitRegister {
  lotId: number;
  unitCode: 'CART' | 'PACKAGE';
  qty: number;
  packageUomId?: number;
}

const MATERIAL_LOT = 'MATERIAL';
const EVENT = 'PICK_UNIT_REGISTER';
/** `package_count` 는 int4 다. */
const MAX_COUNT = 2_147_483_647;
/** `app.qty_t` 는 numeric(20,6) 이다. */
const QTY_LIMIT = new Prisma.Decimal('1e14');
const QTY_SCALE = 6;

const LOT_SELECT = {
  lot_id: true, lot_no: true, lot_type_code: true, uom_id: true, initial_qty: true, package_uom_id: true, qty_per_package: true,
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
    return viewOf(this.prisma, await materialLot(this.prisma, warehouseId, 'lotNo', { lot_no: lotNo }));
  }

  /** 품목 기본값에 적고, 소포장이면 스캔한 LOT 에도 적용한다. */
  async register(
    tx: Tx, warehouseId: bigint, version: number, body: PickUnitRegister, actor: LogisticsWriteActor,
  ): Promise<{ pickUnit: PickUnitView; versionNo: number }> {
    const lot = await materialLot(tx, warehouseId, 'lotId', { lot_id: BigInt(body.lotId) });
    const qty = new Prisma.Decimal(body.qty);
    if (qty.decimalPlaces() > QTY_SCALE || qty.gte(QTY_LIMIT)) throw invalid('qty', ERROR_CODE.RANGE, '수량은 소수 6자리까지 넣을 수 있습니다. 다시 확인하세요.');
    const packageUomId = await packageUomOf(tx, body);

    const updated = await tx.item.updateMany({
      where: { item_id: lot.item.item_id, version_no: version },
      data: { ...(packageUomId === null ? { cart_load_qty: qty } : await packageDefaults(tx, lot.item, qty, packageUomId)), version_no: { increment: 1 } },
    });
    assertUpdated(updated.count);
    // 단위가 재고 단위와 다른 LOT 은 크기를 견줄 수 없어 두고 품목만 고친다.
    const onLot = packageUomId !== null && lot.uom_id === lot.item.base_uom_id;
    if (onLot) {
      const count = lot.initial_qty.dividedBy(qty);
      const fits = isCount(count);
      await tx.lot.update({
        where: { lot_id: lot.lot_id },
        data: {
          package_uom_id: fits ? packageUomId : null, package_count: fits ? count.toNumber() : null, qty_per_package: fits ? qty : null,
          version_no: { increment: 1 },
        },
      });
    }

    const before = await viewOf(tx, lot);
    const after = await viewOf(tx, await materialLot(tx, warehouseId, 'lotId', { lot_id: lot.lot_id }));
    if (actor.terminalAudit !== undefined) {
      await recordTerminalWorkerAudits(tx, actor.terminalAudit, [
        { targetTypeCode: 'ITEM', targetId: lot.item.item_id, eventTypeCode: EVENT, before: itemValues(before.pickUnit), after: itemValues(after.pickUnit) },
        ...(onLot ? [{ targetTypeCode: 'LOT', targetId: lot.lot_id, eventTypeCode: EVENT, before: lotValues(before.pickUnit), after: lotValues(after.pickUnit) }] : []),
      ]);
    }
    return after;
  }
}

const itemValues = (unit: PickUnitView): Prisma.InputJsonObject =>
  ({ packageQty: unit.itemPackageQty, packageUomId: unit.itemPackageUomId, cartLoadQty: unit.itemCartLoadQty });
const lotValues = (unit: PickUnitView): Prisma.InputJsonObject => ({ packageQty: unit.lotPackageQty });

/** 단말 창고에 재고가 있는 자재 LOT. 이동 중 재고는 아직 이 창고에 없다. */
async function materialLot(db: Tx, warehouseId: bigint, fieldName: string, key: Prisma.lotWhereInput): Promise<LotRow> {
  const lot = await db.lot.findFirst({
    where: { ...key, inventory_balance: { some: { warehouse_id: warehouseId, on_hand_qty: { gt: 0 }, inventory_status_code: { not: 'IN_TRANSIT' } } } },
    select: LOT_SELECT,
  });
  if (lot === null) throw invalid(fieldName, ERROR_CODE.INVALID, '이 창고에 없는 LOT 입니다. 라벨을 다시 확인하세요.');
  if (lot.lot_type_code !== MATERIAL_LOT || PRODUCED_ITEM_TYPES.includes(lot.item.item_type_code)) {
    throw invalid(fieldName, ERROR_CODE.INVALID, '포장 단위는 자재에만 쓸 수 있습니다.');
  }
  return lot;
}

async function packageUomOf(tx: Tx, body: PickUnitRegister): Promise<bigint | null> {
  if (body.unitCode === 'CART') {
    if (body.packageUomId !== undefined) throw invalid('packageUomId', ERROR_CODE.INVALID, '대차에는 소포장 단위를 넣지 않습니다.');
    return null;
  }
  if (body.packageUomId === undefined) throw invalid('packageUomId', ERROR_CODE.REQUIRED, '소포장 단위를 고르세요.');
  const uom = await tx.uom.findUnique({ where: { uom_id: BigInt(body.packageUomId) }, select: { uom_id: true } });
  if (uom === null) throw invalid('packageUomId', ERROR_CODE.INVALID, '없는 단위입니다.');
  return uom.uom_id;
}

/**
 * 소포장 크기를 적을 칸 — LOT 기본 크기가 이 크기로 나누어떨어지면 LOT 당 패키징 수량, 아니면 바로 적는 칸.
 * ⛔ LOT 기본 크기는 바꾸지 않는다 — 입하 LOT 을 나누는 값이다. 안 쓰는 칸은 비운다(남기면 다음 입하 LOT 에 옛 크기가 적힌다).
 */
async function packageDefaults(tx: Tx, item: LotRow['item'], qty: Prisma.Decimal, uomId: bigint): Promise<Prisma.itemUncheckedUpdateManyInput> {
  const found = materialLotDefaultsOf(item, await loadStockUomTable(tx, [item.item_id], siteToday()));
  const count = found.status === 'OK' ? found.defaults.lotQty.dividedBy(qty) : null;
  // 관리웹의 품목 저장(`assertPackageDefault`)이 받는 값만 넣는다 — 아니면 그 품목을 관리웹에서 고칠 때 막힌다.
  if (count !== null && isCount(count) && item.default_production_lot_size?.times(10).mod(count).isZero()) {
    return { default_package_count: count.toNumber(), default_package_uom_id: uomId, pick_package_qty: null, pick_package_uom_id: null };
  }
  return { default_package_count: null, default_package_uom_id: null, pick_package_qty: qty, pick_package_uom_id: uomId };
}

const isCount = (count: Prisma.Decimal): boolean => count.isInteger() && count.greaterThan(0) && count.lte(MAX_COUNT);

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

function invalid(fieldName: string, code: (typeof ERROR_CODE)[keyof typeof ERROR_CODE], message: string): ContractException {
  return new ContractException(HttpStatus.BAD_REQUEST, [{ scope: 'field', field: fieldName, code, message }]);
}
