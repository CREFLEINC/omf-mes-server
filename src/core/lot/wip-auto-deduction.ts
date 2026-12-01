import { Prisma } from '@prisma/client';

/**
 * 반제품 옛 자동 연결(피처 017 FR-018 · 전체 흐름 검증 G-1) — 018 배포 전 W/O·연동 W/O 의 투입 스캔을 쓰지 않는 공정이 앞 공정 반제품을
 * 얼마나 썼는가. 이 W/O 실적 합(양품 + 불량, 정정 반영)을 앞 W/O 반제품 LOT 에 생산 순서(`work_order_lot_seq`)대로, LOT 마다
 * 남은 수량(018 R-1 — 실적 − 투입 − 옛 자동 연결 + 조정)을 넘지 않게 덜어 낸다. 넘치는 실적은 덜어 낼 LOT 이 없어 버린다(재료 기록 밖).
 * ⭐ 018 대조 대상 W/O 는 이 함수를 부르지 않는다 — 반제품은 투입 기록만 쓴다(FR-006·023).
 */
export interface WipSourceLot {
  lotId: bigint;
  /** 그 LOT 의 남은 수량(`wipRemaining`). */
  remaining: Prisma.Decimal;
}

const ZERO = new Prisma.Decimal(0);

/** 실적 합 `demand` 를 `lots`(생산 순서)에 덜어 낸 양 — 0 인 LOT 은 빠진다. */
export function wipAutoDeduction(demand: Prisma.Decimal, lots: readonly WipSourceLot[]): { lotId: bigint; qty: Prisma.Decimal }[] {
  let need = demand.isNegative() ? ZERO : demand;
  const taken: { lotId: bigint; qty: Prisma.Decimal }[] = [];
  for (const lot of lots) {
    if (need.lessThanOrEqualTo(0)) break;
    const take = Prisma.Decimal.min(need, Prisma.Decimal.max(ZERO, lot.remaining));
    if (take.greaterThan(0)) taken.push({ lotId: lot.lotId, qty: take });
    need = need.minus(take);
  }
  return taken;
}
