import { Prisma } from '@prisma/client';
import type { PlanWindow } from './plan-window';

export function standardCycleTimeSeconds(value: Prisma.Decimal | null | undefined): number | null {
  return value?.isFinite() && value.gt(0) ? value.toNumber() : null;
}

/**
 * 기준 수량 — 표준 C/T 동안 만드는 수량(사용자 2026-12-02). 금형이 필요한 공정은 그 W/O 금형의 사용 캐비티 수, 그 밖은 1.
 * ⛔ 캐비티(명목)가 아니라 사용 캐비티다 — 한쪽이 막힌 금형은 줄인 수만큼 나온다.
 */
export function standardCycleQty(moldRequired: boolean, moldActiveCavity: number | null | undefined): number {
  return moldRequired && moldActiveCavity != null && moldActiveCavity > 0 ? moldActiveCavity : 1;
}

/** 금형의 사용 캐비티 — 줄이지 않았으면(NULL) 캐비티 전부. */
export function activeCavityOf(mold: { cavity_count: number; active_cavity_count: number | null }): number {
  return mold.active_cavity_count ?? mold.cavity_count;
}

/** 예상 소요시간 = 수량 × 표준 C/T ÷ 기준 수량 — 나눗셈을 마지막에 해 1개당 시간을 소수로 자르지 않는다. */
export function cycleTimeEstimate(
  quantity: Prisma.Decimal | number,
  cycleTime: Prisma.Decimal | null | undefined,
  cycleQty = 1,
) {
  const standardCycleTimeSec = standardCycleTimeSeconds(cycleTime);
  return {
    standardCycleTimeSec,
    standardCycleQty: cycleQty,
    expectedDurationSec: standardCycleTimeSec === null
      ? null
      : new Prisma.Decimal(quantity).mul(standardCycleTimeSec).div(cycleQty).toNumber(),
    cycleTimeSource: standardCycleTimeSec === null ? 'UNSET' as const : 'ROUTING_OPERATION' as const,
  };
}

/** 예상 소요시간이 가동 창(교대 또는 근무일 하루)보다 긴가 — 계획 시각은 창 그대로 두고 경고만 한다(사용자 2026-12-02). */
export function exceedsWindow(available: PlanWindow, expectedDurationSec: number | null): boolean {
  return expectedDurationSec !== null && Math.ceil(expectedDurationSec * 1000) > available.plannedEndAt.getTime() - available.plannedStartAt.getTime();
}

/** 최대 수량 = 가동 초 × (100 − 예상 중단 %) ÷ 100 × 기준 수량 ÷ C/T — 곱을 먼저 해 1개당 시간을 소수로 자르지 않는다(10초에 3개면 3.333…초가 아니다). */
export function cycleTimeCapacity(availableSeconds: number, cycleTimeSeconds: number, decimalScale: number, cycleQty = 1, stopPct = 0): number {
  return new Prisma.Decimal(availableSeconds)
    .mul(cycleQty)
    .mul(new Prisma.Decimal(100).minus(stopPct))
    .div(new Prisma.Decimal(cycleTimeSeconds).mul(100))
    .toDecimalPlaces(decimalScale, Prisma.Decimal.ROUND_DOWN)
    .toNumber();
}
