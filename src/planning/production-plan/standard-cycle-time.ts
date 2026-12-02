import { Prisma } from '@prisma/client';
import type { PlanWindow } from './plan-window';

export function standardCycleTimeSeconds(value: Prisma.Decimal | null | undefined): number | null {
  return value?.isFinite() && value.gt(0) ? value.toNumber() : null;
}

export function cycleTimeEstimate(
  quantity: Prisma.Decimal | number,
  cycleTime: Prisma.Decimal | null | undefined,
) {
  const standardCycleTimeSec = standardCycleTimeSeconds(cycleTime);
  return {
    standardCycleTimeSec,
    expectedDurationSec: standardCycleTimeSec === null
      ? null
      : new Prisma.Decimal(quantity).mul(standardCycleTimeSec).toNumber(),
    cycleTimeSource: standardCycleTimeSec === null ? 'UNSET' as const : 'ROUTING_OPERATION' as const,
  };
}

export function cycleTimeWindow(available: PlanWindow, expectedDurationSec: number | null): PlanWindow {
  if (expectedDurationSec === null || expectedDurationSec <= 0) return available;
  const end = available.plannedStartAt.getTime() + Math.ceil(expectedDurationSec * 1000);
  return { plannedStartAt: available.plannedStartAt, plannedEndAt: new Date(end) };
}

/** 최대 수량 = 가동 초 × 기준 수량 ÷ C/T — 곱을 먼저 해 1개당 시간을 소수로 자르지 않는다(10초에 3개면 3.333…초가 아니다). */
export function cycleTimeCapacity(availableSeconds: number, cycleTimeSeconds: number, decimalScale: number, cycleQty = 1): number {
  return new Prisma.Decimal(availableSeconds)
    .mul(cycleQty)
    .div(cycleTimeSeconds)
    .toDecimalPlaces(decimalScale, Prisma.Decimal.ROUND_DOWN)
    .toNumber();
}
