import { Prisma } from '@prisma/client';

import { LotTally, heldQty } from '../work-order/close-adjustment/close-adjustment-rules';

/**
 * 반납 여지(사용자 결정 2026-12-10) — 실적으로 쓴 양을 빼고 남은 양만 반납 입고로 받는다.
 *
 * - 쓴 양 = 최종 마감 대조의 기대 사용량(BOM × 실적 합, 재고 단위). 어느 LOT 을 먼저 썼는지는 기록이 없어 LOT 별로 나누지 않고
 *   «W/O · 품목» 하나로 센다 — 같은 품목 LOT 들이 남은 양을 함께 쓴다.
 * - 품목 남은 양 = Σ(가진 양 − 폐기 − 창고 반납) + Σ 채움 − 기대 사용량. 현장 반납은 기록일 뿐 실물이 아직 현장에 있어 빼지 않는다.
 * - 남은 양 참고값 = min(LOT 상한, 품목 남은 양), 받는 상한 = min(LOT 상한, 품목 남은 양 + 기대 사용량 × 허용 %).
 * - 기대 사용량을 재고 단위로 못 바꾸면(`null`) 셀 수 없다 — LOT 상한만 본다.
 * ⛔ 순수 함수다 — 기대 사용량·허용 %·창고 반납(귀속 없음 포함)은 호출자가 정한다.
 */

const ZERO = new Prisma.Decimal(0);
const nonNegative = (value: Prisma.Decimal) => (value.isNegative() ? ZERO : value);

/** 품목 하나의 LOT 재료 — `warehouseReturned` 는 이 W/O 가 가진 뒤 창고로 돌아온 양(최종 마감 뒤 귀속 없음 반납 포함). */
export interface RoomLot {
  tally: LotTally;
  warehouseReturned: Prisma.Decimal;
}

/** W/O · 품목 하나의 반납 여지 — 남은 양 참고값(`suggested`)과 받는 상한(`max`). */
export interface ItemRoom {
  suggested: Prisma.Decimal;
  max: Prisma.Decimal;
}

/** 셀 수 없으면(기대 사용량 환산 불가) `null`. */
export function itemReturnRoom(lots: readonly RoomLot[], expected: Prisma.Decimal | null, tolerancePct: Prisma.Decimal): ItemRoom | null {
  if (expected === null) return null;
  const supply = lots.reduce(
    (acc, lot) => acc.plus(heldQty(lot.tally)).minus(lot.tally.scrapped).minus(lot.tally.purged ?? ZERO).minus(lot.warehouseReturned).plus(lot.tally.filled),
    ZERO,
  );
  const left = supply.minus(expected);
  return { suggested: nonNegative(left), max: nonNegative(left.plus(expected.times(tolerancePct).dividedBy(100))) };
}

/**
 * 버린 양(폐기·퍼지)이 있는 LOT 의 남은 양 — LOT 상한은 이 값도 넘지 못한다. 버린 자재는 창고로 돌아올 수 없는데, 품목 여지는
 * 같은 품목의 다른 LOT 이 채워 주므로 이 LOT 으로 버린 양까지 받게 된다. 버린 양이 없으면 `null`(LOT 상한 그대로).
 */
export function lotLeftAfterDiscard({ tally, warehouseReturned }: RoomLot): Prisma.Decimal | null {
  const discarded = tally.scrapped.plus(tally.purged ?? ZERO);
  return discarded.isZero() ? null : nonNegative(heldQty(tally).minus(warehouseReturned).minus(discarded));
}

/** LOT 하나의 반납 가능 양과 남은 양 참고값 — LOT 단위 자릿수에서 버린다(적을 수 있는 값만 낸다). */
export interface LotRoom {
  returnable: Prisma.Decimal;
  suggested: Prisma.Decimal;
}

/**
 * @param lotCap LOT 상한(가진 양 − 그 뒤 반납).
 * @param used 같은 요청의 앞 줄이 이미 쓴 품목 여지.
 */
export function lotReturnRoom(lotCap: Prisma.Decimal, room: ItemRoom | null, decimalScale: number, used: Prisma.Decimal = ZERO): LotRoom {
  const cut = (value: Prisma.Decimal) => nonNegative(value).toDecimalPlaces(decimalScale, Prisma.Decimal.ROUND_DOWN);
  if (room === null) return { returnable: cut(lotCap), suggested: cut(lotCap) };
  return {
    returnable: cut(Prisma.Decimal.min(lotCap, room.max.minus(used))),
    suggested: cut(Prisma.Decimal.min(lotCap, room.suggested.minus(used))),
  };
}
