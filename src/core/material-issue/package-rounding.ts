import { Prisma } from '@prisma/client';

import { loadStockUomTable } from '../bom/stock-uom';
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

/** 요청 줄에 실을 수량. 맞추지 않았으면 필요 수량·소포장 크기를 비운다. */
export interface PackageFit {
  requestedQty: Prisma.Decimal;
  requiredQty: Prisma.Decimal | null;
  packageQty: Prisma.Decimal | null;
}

/**
 * 품목별 소포장 크기 = LOT 기본 크기(재고 단위) ÷ LOT 당 패키징 수량.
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
    where: { item_id: { in: ids }, default_package_count: { gt: 0 }, item_type_code: { notIn: PRODUCED_ITEM_TYPES } },
    select: {
      item_id: true, default_lot_storage_uom_id: true, default_production_lot_size: true,
      default_package_count: true, default_package_uom_id: true,
    },
  });
  if (items.length === 0) return packages;
  const table = await loadStockUomTable(db, items.map((item) => item.item_id), onDate);
  for (const item of items) {
    const defaults = materialLotDefaultsOf(item, table);
    if (defaults.status !== 'OK') continue;
    const size = packageSizeOf(defaults.defaults);
    const stockUomId = table.stockUomOf.get(item.item_id);
    if (size === null || stockUomId === undefined) continue;
    packages.set(item.item_id, { size, stockUomId, packageUomId: item.default_package_uom_id });
  }
  return packages;
}

/**
 * 필요 수량을 소포장 배수로 맞춘다(250 → 300). 출고 «요청» 단계에서 맞춰 피킹 계획·출고 수량이 요청과 같아지게 한다 —
 * 그래야 「출고 ≤ 요청」(`ck_material_issue_line_qty`)을 건드리지 않는다.
 * ⛔ 요청 단위가 재고 단위가 아니면 맞추지 않는다 — 소포장 크기는 재고 단위라 견줄 수 없다.
 */
export function fitToPackage(need: Prisma.Decimal, uomId: bigint, pack: ItemPackage | undefined): PackageFit {
  if (pack === undefined || pack.stockUomId !== uomId || !need.greaterThan(0)) {
    return { requestedQty: need, requiredQty: null, packageQty: null };
  }
  const fitted = need.dividedBy(pack.size).ceil().times(pack.size);
  return fitted.equals(need)
    ? { requestedQty: need, requiredQty: null, packageQty: null }
    : { requestedQty: fitted, requiredQty: need, packageQty: pack.size };
}

/** 요청 줄 묶음을 한 번에 맞춘다 — 품목 소포장을 한 번만 읽는다. */
export async function fitLinesToPackage<T extends { item_id: bigint; uom_id: bigint; requested_qty: Prisma.Decimal }>(
  db: Parameters<typeof itemPackages>[0],
  lines: readonly T[],
  onDate: string,
): Promise<(T & { required_qty: Prisma.Decimal | null; package_qty: Prisma.Decimal | null })[]> {
  const packages = await itemPackages(db, lines.map((line) => line.item_id), onDate);
  return lines.map((line) => {
    const fit = fitToPackage(line.requested_qty, line.uom_id, packages.get(line.item_id));
    return { ...line, requested_qty: fit.requestedQty, required_qty: fit.requiredQty, package_qty: fit.packageQty };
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
    : { requestedQty: fit.requiredQty, requiredQty: null, packageQty: null };
}

/** 배정 결품을 요청 라인 번호별로 합친다. */
export function shortageByLine(shortages: readonly { requestLineNo: number; shortQty: Prisma.Decimal }[]): Map<number, Prisma.Decimal> {
  const short = new Map<number, Prisma.Decimal>();
  for (const row of shortages) short.set(row.requestLineNo, (short.get(row.requestLineNo) ?? new Prisma.Decimal(0)).plus(row.shortQty));
  return short;
}
