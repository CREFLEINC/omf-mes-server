import { Prisma } from '@prisma/client';

/**
 * 반제품 대조(피처 018 FR-005 · R-3) — 최종 마감 때 그 W/O 의 반제품 투입 합이 실적 합보다 적은지 본다. 같은 품목이 한 단계 넘어가므로 1:1 이다.
 * 대상은 018 배포 뒤 배포된 W/O(`wip_reconcile`) ∧ 연동 아님 ∧ Routing 에 외주가 아닌 바로 앞 공정이 있음(K-3 — 선후행은 보지 않는다).
 * 넘침(공정 중 손실)은 막지 않는다(US2-4).
 */
export interface WipReconcileFacts {
  /** 실적 합(양품 + 불량·보류·폐기·재작업, 정정 반영) — 020 `producedTotal` 과 같은 값. W/O 단위. */
  producedQty: Prisma.Decimal;
  /** 살아 있는 반제품 투입 합(길 상관없음) — W/O 단위로 바꾼 값. */
  wipInputQty: Prisma.Decimal;
  shortageQty: Prisma.Decimal;
  /** W/O 단위로 바꿀 수 없는 반제품 투입이 있다 — 대상이면 막는다. */
  unconvertible: boolean;
}

export interface WipShortageBlocker {
  code: 'WIP_INPUT_SHORTAGE';
  producedQty: Prisma.Decimal;
  wipInputQty: Prisma.Decimal;
  shortageQty: Prisma.Decimal;
  unconvertible: boolean;
}

const ZERO = new Prisma.Decimal(0);

export function isWipReconcileTarget(input: { wipReconcile: boolean; trackingSystem: boolean; hasSourceOperation: boolean }): boolean {
  return input.wipReconcile && !input.trackingSystem && input.hasSourceOperation;
}

/** 실적 합과 반제품 투입(W/O 단위, 바꿀 수 없으면 null)으로 대조 값 — 부족 = max(0, 실적 − 투입). */
export function wipReconcileOfInputs(producedQty: Prisma.Decimal, inputs: readonly (Prisma.Decimal | null)[]): WipReconcileFacts {
  const counted = inputs.filter((qty): qty is Prisma.Decimal => qty !== null);
  const wipInputQty = counted.reduce((acc, qty) => acc.plus(qty), ZERO);
  return {
    producedQty, wipInputQty, shortageQty: Prisma.Decimal.max(ZERO, producedQty.minus(wipInputQty)), unconvertible: counted.length !== inputs.length,
  };
}

/** 대상이고 부족(또는 환산 불가)이면 막힘 — 020 막힘 목록에 같이 실린다. */
export function wipReconcileBlocker(target: boolean, facts: WipReconcileFacts): WipShortageBlocker | null {
  if (!target || (facts.shortageQty.lessThanOrEqualTo(0) && !facts.unconvertible)) return null;
  return { code: 'WIP_INPUT_SHORTAGE', ...facts };
}
