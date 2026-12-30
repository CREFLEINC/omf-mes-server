import { Prisma } from '@prisma/client';

import { loadStockUomTable, type StockUomTable } from '../bom/stock-uom';
import { materialLotDefaultsOf, packageSizeOf } from '../lot/material-lot-po-plan';

type Reader = Parameters<typeof loadStockUomTable>[0];

/** 생산 LOT 으로 만드는 품목 — 소포장 분할은 자재 LOT 만이라 이 품목의 요청은 맞추지 않는다. */
export const PRODUCED_ITEM_TYPES = ['SEMI_FINISHED', 'FINISHED'];

/** 품목 마스터의 소포장 — 크기는 재고 단위다. */
export interface ItemPackage {
  size: Prisma.Decimal;
  stockUomId: bigint;
  packageUomId: bigint | null;
}

/** 요청 수량을 맞출 단위 — 품목 소포장, 또는 대차로 나르는 품목이면 대차 한 대. */
export interface RequestUnit extends ItemPackage {
  cart?: boolean;
}

/** 요청 줄에 실을 수량. 맞추지 않았으면 필요 수량·소포장 크기를 비운다. */
export interface PackageFit {
  requestedQty: Prisma.Decimal;
  requiredQty: Prisma.Decimal | null;
  packageQty: Prisma.Decimal | null;
  /** 대차 적재 수량 — 대차를 쓰는 품목이면 올림이 없어도 남는다. 이때 `packageQty` 는 비운다. */
  cartLoadQty: Prisma.Decimal | null;
}

type ItemPackageDefaults = Parameters<typeof materialLotDefaultsOf>[0]
  & Pick<Prisma.itemGetPayload<object>, 'default_package_uom_id' | 'pick_package_qty' | 'pick_package_uom_id'>;

/** 품목 하나의 소포장 — LOT 기본 크기로 나타낼 수 없는 크기는 PDA 가 바로 적은 칸(`pick_package_qty`)에 있다. */
export function itemPackageOf(item: ItemPackageDefaults, table: StockUomTable): Pick<ItemPackage, 'size' | 'packageUomId'> | null {
  const found = materialLotDefaultsOf(item, table);
  const size = found.status === 'OK' ? packageSizeOf(found.defaults) : null;
  if (size !== null) return { size, packageUomId: item.default_package_uom_id };
  return item.pick_package_qty === null ? null : { size: item.pick_package_qty, packageUomId: item.pick_package_uom_id };
}

/**
 * 품목별 소포장 크기 = LOT 기본 크기(재고 단위) ÷ LOT 당 패키징 수량, 없으면 바로 적은 크기.
 * ⭐ 입하 자동 LOT 이 쓰는 계산(`materialLotDefaultsOf`·`packageSizeOf`)을 그대로 쓴다 — 두 곳의 크기가 갈리면 요청 수량과
 *    입하된 봉지가 어긋난다. 기본값이 없거나 딱 나누어떨어지지 않는 품목은 결과에 넣지 않는다.
 */
export async function itemPackages(
  db: Reader & Pick<Prisma.TransactionClient, 'item'>,
  itemIds: readonly bigint[],
  onDate: string,
): Promise<Map<bigint, ItemPackage>> {
  const ids = [...new Set(itemIds)];
  const packages = new Map<bigint, ItemPackage>();
  if (ids.length === 0) return packages;
  const items = await db.item.findMany({
    where: {
      item_id: { in: ids }, item_type_code: { notIn: PRODUCED_ITEM_TYPES },
      OR: [{ default_package_count: { gt: 0 } }, { pick_package_qty: { gt: 0 } }],
    },
    select: {
      item_id: true, default_lot_storage_uom_id: true, default_production_lot_size: true,
      default_package_count: true, default_package_uom_id: true, pick_package_qty: true, pick_package_uom_id: true,
    },
  });
  if (items.length === 0) return packages;
  const table = await loadStockUomTable(db, items.map((item) => item.item_id), onDate);
  for (const item of items) {
    const pack = itemPackageOf(item, table);
    const stockUomId = table.stockUomOf.get(item.item_id);
    if (pack === null || stockUomId === undefined) continue;
    packages.set(item.item_id, { ...pack, stockUomId });
  }
  return packages;
}

/**
 * 품목별 요청 단위 — 대차 적재 수량이 있으면 그 수량, 없으면 소포장(사용자 결정 2026-12-28).
 * ⛔ 피킹·출고의 LOT 분할은 `itemPackages` 를 쓴다 — 대차 수량이 섞이면 라벨과 LOT 이 봉지와 다르게 나뉜다.
 */
export async function requestUnits(
  db: Parameters<typeof itemPackages>[0],
  itemIds: readonly bigint[],
  onDate: string,
): Promise<Map<bigint, RequestUnit>> {
  const units = new Map<bigint, RequestUnit>(await itemPackages(db, itemIds, onDate));
  if (itemIds.length === 0) return units;
  const carts = await db.item.findMany({
    where: { item_id: { in: [...new Set(itemIds)] }, cart_load_qty: { gt: 0 }, item_type_code: { notIn: PRODUCED_ITEM_TYPES } },
    select: { item_id: true, base_uom_id: true, cart_load_qty: true },
  });
  for (const item of carts) {
    if (item.cart_load_qty === null) continue;
    units.set(item.item_id, { size: item.cart_load_qty, stockUomId: item.base_uom_id, packageUomId: null, cart: true });
  }
  return units;
}

/**
 * 필요 수량을 소포장(대차 품목은 대차 한 대) 배수로 맞춘다(250 → 300). 출고 «요청» 단계에서 맞춰 피킹 계획·출고 수량이 요청과 같아지게 한다 —
 * 그래야 「출고 ≤ 요청」(`ck_material_issue_line_qty`)을 건드리지 않는다.
 * ⛔ 요청 단위가 재고 단위가 아니면 맞추지 않는다 — 소포장 크기는 재고 단위라 견줄 수 없다.
 */
export function fitToPackage(need: Prisma.Decimal, uomId: bigint, pack: RequestUnit | undefined): PackageFit {
  if (pack === undefined || pack.stockUomId !== uomId || !need.greaterThan(0)) {
    return { requestedQty: need, requiredQty: null, packageQty: null, cartLoadQty: null };
  }
  const cartLoadQty = pack.cart === true ? pack.size : null;
  const fitted = need.dividedBy(pack.size).ceil().times(pack.size);
  return fitted.equals(need)
    ? { requestedQty: need, requiredQty: null, packageQty: null, cartLoadQty }
    : { requestedQty: fitted, requiredQty: need, packageQty: cartLoadQty === null ? pack.size : null, cartLoadQty };
}

/** 요청 줄 묶음을 한 번에 맞춘다 — 품목 요청 단위를 한 번만 읽는다. */
export async function fitLinesToPackage<T extends { item_id: bigint; uom_id: bigint; requested_qty: Prisma.Decimal }>(
  db: Parameters<typeof itemPackages>[0],
  lines: readonly T[],
  onDate: string,
): Promise<(T & Record<'required_qty' | 'package_qty' | 'cart_load_qty', Prisma.Decimal | null>)[]> {
  const units = await requestUnits(db, lines.map((line) => line.item_id), onDate);
  return lines.map((line) => {
    const fit = fitToPackage(line.requested_qty, line.uom_id, units.get(line.item_id));
    return { ...line, requested_qty: fit.requestedQty, required_qty: fit.requiredQty, package_qty: fit.packageQty, cart_load_qty: fit.cartLoadQty };
  });
}

/**
 * 피킹 배정이 맞춘 요청을 다 채우지 못했으면 맞춤을 그만큼 되돌린다 — 요청 = max(필요 수량, 배정량).
 * ⭐ 맞춤 때문에 부족이 생기거나 요청이 닫히지 않는 일을 막는다(배정량 < 맞춘 요청이면 출고가 요청에 못 미쳐 요청이 열린 채 남는다).
 *    필요 수량에도 못 미치면 요청은 필요 수량이고, 모자란 양은 맞추기 전과 같이 배정의 결품으로 남는다.
 */
export function settleFitToAllocation(fit: PackageFit, shortQty: Prisma.Decimal): PackageFit {
  if (fit.requiredQty === null || !shortQty.greaterThan(0)) return fit;
  const requested = Prisma.Decimal.max(fit.requiredQty, fit.requestedQty.minus(shortQty));
  return requested.greaterThan(fit.requiredQty)
    ? { ...fit, requestedQty: requested }
    : { ...fit, requestedQty: fit.requiredQty, requiredQty: null, packageQty: null };
}

/** 배정 결품을 요청 라인 번호별로 합친다. */
export function shortageByLine(shortages: readonly { requestLineNo: number; shortQty: Prisma.Decimal }[]): Map<number, Prisma.Decimal> {
  const short = new Map<number, Prisma.Decimal>();
  for (const row of shortages) short.set(row.requestLineNo, (short.get(row.requestLineNo) ?? new Prisma.Decimal(0)).plus(row.shortQty));
  return short;
}
