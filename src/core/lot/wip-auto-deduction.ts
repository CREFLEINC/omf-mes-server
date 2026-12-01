import { Prisma } from '@prisma/client';

/**
 * 반제품 자동 차감(피처 017 FR-018 · 전체 흐름 검증 G-1) — 투입 스캔을 쓰지 않는 공정 W/O 가 앞 공정 반제품을 얼마나 썼는가.
 * 이 W/O 실적 합(양품 + 불량, 정정 반영)을 앞 W/O 반제품 LOT 에 생산 순서(`work_order_lot_seq`)대로, LOT 마다
 * 「실적 배분 합 − 다른 W/O 투입 − 조정」을 넘지 않게 덜어 낸다. 넘치는 실적은 덜어 낼 LOT 이 없어 버린다(재료 기록 밖).
 * ⭐ 018(반제품 수량 재고)이 남은 수량에 같은 함수를 쓴다 — 조정 표가 없으면 조정은 0 이다.
 */
export interface WipSourceLot {
  lotId: bigint;
  /** 그 반제품 LOT 에 배분된 실적 양품 합. */
  produced: Prisma.Decimal;
  /** 다른 W/O 가 그 LOT 을 투입한 합(정정된 원 투입 제외). */
  consumedElsewhere: Prisma.Decimal;
  /** 018 조정 — 없으면 0. */
  adjusted?: Prisma.Decimal;
}

const ZERO = new Prisma.Decimal(0);

/** 덜어 낼 수 있는 양 — 0 아래로 내려가지 않는다. */
export function wipAvailable(lot: WipSourceLot): Prisma.Decimal {
  const left = lot.produced.minus(lot.consumedElsewhere).minus(lot.adjusted ?? ZERO);
  return left.isNegative() ? ZERO : left;
}

/** 실적 합 `demand` 를 `lots`(생산 순서)에 덜어 낸 양 — 0 인 LOT 은 빠진다. */
export function wipAutoDeduction(demand: Prisma.Decimal, lots: readonly WipSourceLot[]): { lotId: bigint; qty: Prisma.Decimal }[] {
  let need = demand.isNegative() ? ZERO : demand;
  const taken: { lotId: bigint; qty: Prisma.Decimal }[] = [];
  for (const lot of lots) {
    if (need.lessThanOrEqualTo(0)) break;
    const take = Prisma.Decimal.min(need, wipAvailable(lot));
    if (take.greaterThan(0)) taken.push({ lotId: lot.lotId, qty: take });
    need = need.minus(take);
  }
  return taken;
}
