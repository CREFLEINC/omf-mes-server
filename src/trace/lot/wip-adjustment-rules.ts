import { Prisma } from '@prisma/client';

/** 반제품 조정 거절(피처 018 contracts §10). `limit` 은 화면 「남은/최대」 안내 값이다. */
export type WipAdjustmentError =
  | { code: 'RANGE'; message: string; limit: 0 }
  | { code: 'WIP_QTY_EXCEEDED' | 'WIP_ADJUST_OVER'; message: string; limit: number };

/**
 * 조정 한 건의 판정 — 줄이기(음수)는 남은 수량까지, 늘리기(양수)는 누계 조정이 0 을 넘지 않을 때까지(FR-012 · R-7).
 * 늘리기의 상한 덕에 남은 수량은 「실적 − 투입 − 옛 자동 연결」을 넘지 않는다(명세 경계 「조정 취소」).
 */
export function wipAdjustmentError(
  adjustQty: Prisma.Decimal, quantity: { remaining: Prisma.Decimal; adjusted: Prisma.Decimal },
): WipAdjustmentError | null {
  if (adjustQty.isZero()) return { code: 'RANGE', message: '조정 수량은 0 일 수 없습니다.', limit: 0 };
  if (adjustQty.isNegative()) {
    if (adjustQty.abs().lessThanOrEqualTo(quantity.remaining)) return null;
    return { code: 'WIP_QTY_EXCEEDED', message: `남은 수량을 넘습니다 (남은 ${quantity.remaining.toString()})`, limit: quantity.remaining.toNumber() };
  }
  const max = Prisma.Decimal.max(0, quantity.adjusted.negated());
  if (adjustQty.lessThanOrEqualTo(max)) return null;
  return { code: 'WIP_ADJUST_OVER', message: `늘릴 수 있는 양을 넘습니다 (최대 ${max.toString()})`, limit: max.toNumber() };
}
