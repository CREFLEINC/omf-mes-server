import { Prisma } from '@prisma/client';

/**
 * 최종 마감 일괄 매칭(피처 017 R-6 · FR-015~017) — 재료 LOT 을 순서대로 놓고 생산 LOT 마다 몫만큼 앞에서부터 덜어 낸다.
 *
 * - 몫 = 그 재료 품목의 쓴 양 합 × (그 생산 LOT 생산 수량 ÷ 생산 수량 합). 끝수는 마지막 생산 LOT 이 받는다 —
 *   그래서 재료 LOT 별 매칭 합 = 그 LOT 의 쓴 양이다(가정 ①).
 * - 계산은 재료 LOT 의 재고 단위 그대로다 — BOM 소요량과 단위 환산을 쓰지 않는다(결정 1).
 * - 같은 재료 LOT 이 순서 두 군데에 나오면 같은 생산 LOT 에 대한 몫을 더해 한 줄로 낸다(`uq_lot_relation`).
 * ⛔ 순수 함수다 — 순서·쓴 양은 호출자(재료 모으기)가 정한다.
 */

/** 재료 한 덩이 — 같은 품목 안에서 순서대로 늘어선다(투입 스캔·출고·반제품 생산 순서). `qty` 는 그 덩이에서 쓴 양이다. */
export interface MaterialPortion {
  lotId: bigint;
  qty: Prisma.Decimal;
}

/** 재료 품목 하나 — 방식(`allocation_method_code`)과 재료 LOT 재고 단위를 함께 든다. */
export interface MaterialGroup {
  itemId: bigint;
  uomId: bigint;
  methodCode: string;
  portions: MaterialPortion[];
}

/** 생산 LOT 하나 — 생산 순서대로 늘어선다. `producedQty` 는 배분 양품 + 불량 몫이다. */
export interface ProducedLot {
  lotId: bigint;
  producedQty: Prisma.Decimal;
}

export interface FinalCloseMatch {
  productLotId: bigint;
  materialLotId: bigint;
  materialItemId: bigint;
  /** 재료 LOT 에서 덜어 낸 양(재료 LOT 재고 단위). */
  materialQty: Prisma.Decimal;
  materialUomId: bigint;
  /** 그 생산 LOT 의 생산 수량 — `lot_relation.relation_qty` 의 지금 뜻(관여 생산 수량). */
  producedQty: Prisma.Decimal;
  methodCode: string;
}

/** 저장 칸(`numeric(18,6)`)의 자릿수 — 몫을 이 자리에서 끊고 남는 끝수는 마지막 생산 LOT 에 둔다. */
export const MATCH_SCALE = 6;
const ZERO = new Prisma.Decimal(0);

/** 생산 LOT 마다 몫 — 마지막 생산 LOT 이 끝수를 받아 합이 `total` 과 같다. */
export function sharesOf(total: Prisma.Decimal, products: readonly ProducedLot[]): Prisma.Decimal[] {
  const sum = products.reduce((acc, product) => acc.plus(product.producedQty), ZERO);
  if (sum.lessThanOrEqualTo(0) || total.lessThanOrEqualTo(0)) return products.map(() => ZERO);
  let given = ZERO;
  return products.map((product, index) => {
    if (index === products.length - 1) return total.minus(given);
    const share = total.times(product.producedQty).dividedBy(sum).toDecimalPlaces(MATCH_SCALE, Prisma.Decimal.ROUND_HALF_UP);
    given = given.plus(share);
    return share;
  });
}

/** 재료 품목 하나를 생산 LOT 들에 덜어 낸다. 0 이하 덩이는 빠진다. */
function matchGroup(group: MaterialGroup, products: readonly ProducedLot[]): FinalCloseMatch[] {
  const portions = group.portions.filter((portion) => portion.qty.greaterThan(0)).map((portion) => ({ ...portion }));
  const total = portions.reduce((acc, portion) => acc.plus(portion.qty), ZERO);
  const shares = sharesOf(total, products);
  const merged = new Map<string, FinalCloseMatch>();
  let cursor = 0;
  products.forEach((product, index) => {
    let need = shares[index];
    while (need.greaterThan(0) && cursor < portions.length) {
      const portion = portions[cursor];
      const take = Prisma.Decimal.min(need, portion.qty);
      const key = `${product.lotId}:${portion.lotId}`;
      const seen = merged.get(key);
      if (seen !== undefined) seen.materialQty = seen.materialQty.plus(take);
      else merged.set(key, {
        productLotId: product.lotId, materialLotId: portion.lotId, materialItemId: group.itemId, materialQty: take,
        materialUomId: group.uomId, producedQty: product.producedQty, methodCode: group.methodCode,
      });
      portion.qty = portion.qty.minus(take);
      need = need.minus(take);
      if (portion.qty.lessThanOrEqualTo(0)) cursor += 1;
    }
  });
  return [...merged.values()].filter((match) => match.materialQty.greaterThan(0));
}

/** 생산 수량이 0 이하인 생산 LOT 은 몫이 없다. 생산 LOT 이 없으면 매칭도 없다(실적 없는 W/O). */
export function matchFinalClose(groups: readonly MaterialGroup[], products: readonly ProducedLot[]): FinalCloseMatch[] {
  const producing = products.filter((product) => product.producedQty.greaterThan(0));
  if (producing.length === 0) return [];
  return groups.flatMap((group) => matchGroup(group, producing));
}

/** 생산 LOT 의 생산 순서 — 선발행 순번 → (같거나 없으면) 첫 배분 시각 → LOT id(FR-016). */
export interface ProductOrderKey {
  lotId: bigint;
  seq: number | null;
  firstAllocatedAt: Date | null;
}

export function compareProductOrder(a: ProductOrderKey, b: ProductOrderKey): number {
  if (a.seq !== b.seq) {
    if (a.seq === null) return 1;
    if (b.seq === null) return -1;
    return a.seq - b.seq;
  }
  const at = (a.firstAllocatedAt?.getTime() ?? Number.MAX_SAFE_INTEGER) - (b.firstAllocatedAt?.getTime() ?? Number.MAX_SAFE_INTEGER);
  if (at !== 0) return at;
  return a.lotId < b.lotId ? -1 : a.lotId > b.lotId ? 1 : 0;
}

/**
 * 실적 한 건의 불량 몫(R-6) — 그 실적의 불량(불량·보류·폐기·재작업)을 그 실적 배분 LOT 들에 양품 비례로 나눈다.
 * 배분이 없으면 `fallbackLotId`(그 W/O 의 마지막 생산 LOT)에 둔다. 끝수는 마지막 배분 LOT 이 받는다.
 */
export function defectShares(
  defectQty: Prisma.Decimal, allocations: readonly { lotId: bigint; qty: Prisma.Decimal }[], fallbackLotId: bigint | null,
): { lotId: bigint; qty: Prisma.Decimal }[] {
  if (defectQty.lessThanOrEqualTo(0)) return [];
  const weighted = allocations.filter((allocation) => allocation.qty.greaterThan(0));
  if (weighted.length === 0) return fallbackLotId === null ? [] : [{ lotId: fallbackLotId, qty: defectQty }];
  const shares = sharesOf(defectQty, weighted.map((allocation) => ({ lotId: allocation.lotId, producedQty: allocation.qty })));
  return weighted.map((allocation, index) => ({ lotId: allocation.lotId, qty: shares[index] }));
}
