import { Prisma } from '@prisma/client';

import { localToday } from './validation';

/**
 * 마감 3분류 판정. 조회(`WorkOrderProgress.completionJudgmentCode`)와 마감(PR ⑥ `:close` 본문
 * 검증)이 **같은 함수**를 쓴다 — 계약 ⌜조회와 마감이 다른 값을 내면 안 된다⌝.
 */
export type CompletionJudgment = 'UNDER' | 'NORMAL' | 'OVER';

/**
 * 「정상」의 폭은 지시수량의 `tolerancePct` % 다(공장 정책 `close-tolerance.ts` · 사용자 결정 2026-12-24) — 양품이 지시 × (1 − %) 보다 적으면 미달,
 * 지시 × (1 + %) 보다 많으면 초과다. 나누지 않고 100 을 곱해 견준다 — 목록 거르기 SQL(`COMPLETION_JUDGMENT_SQL`)과 같은 식이다.
 */
export function judgeCompletion(goodSum: Prisma.Decimal, orderQty: Prisma.Decimal, tolerancePct: Prisma.Decimal): CompletionJudgment {
  const good = goodSum.times(100);
  if (good.lessThan(orderQty.times(new Prisma.Decimal(100).minus(tolerancePct)))) return 'UNDER';
  return good.greaterThan(orderQty.times(tolerancePct.plus(100))) ? 'OVER' : 'NORMAL';
}

/** `judgeCompletion` 을 SQL 로 — 양품 합 · 지시수량 · 허용 % 식을 받는다. */
export function completionJudgmentSql(good: Prisma.Sql, orderQty: Prisma.Sql, tolerancePct: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`CASE WHEN ${good} * 100 < ${orderQty} * (100 - ${tolerancePct}) THEN 'UNDER'
                  WHEN ${good} * 100 > ${orderQty} * (100 + ${tolerancePct}) THEN 'OVER'
                  ELSE 'NORMAL' END`;
}

export type SuggestedVarianceReason = 'OVER_PRODUCTION' | 'SHIFT_END' | 'PLAN_CHANGE' | 'OTHER';

/** 사유를 고르는 데 쓰는 사실 — 공장 시간대와, 이 W/O 가 채우다 만 LOT 이 있는가. */
export interface VarianceReasonBasis {
  timezone: string | null;
  unfilledLot: boolean;
}

/**
 * 마감 창이 미리 골라 둘 사유(사용자 결정 2026-12-21). 작업자가 바꿀 수 있고 `:close` 는 이 값으로 검증하지 않는다.
 * 미달인데 채우다 만 LOT 이 있으면 교대가 끝나 넘기는 것으로 본다(사용자 결정 2026-12-29) — 다음 W/O 가 그 LOT 을 이어 채운다.
 * 그 밖의 미달은 공장 날짜로 가른다 — 계획 종료일 전에 접는 미달은 계획이 바뀐 것이고, 종료일을 넘겨 못 채운 원인은 서버가 모른다.
 * 현장은 중단 사유를 아직 적지 않아(2026-12-21 기록 0건) 그쪽에서 원인을 가져올 수 없다.
 */
export function suggestVarianceReason(
  judgment: CompletionJudgment,
  plannedEndAt: Date | null,
  now: Date,
  { timezone, unfilledLot }: VarianceReasonBasis,
): SuggestedVarianceReason | undefined {
  if (judgment === 'OVER') return 'OVER_PRODUCTION';
  if (judgment === 'NORMAL') return undefined;
  if (unfilledLot) return 'SHIFT_END';
  const beforeEndDay = plannedEndAt !== null && localToday(now, timezone) < localToday(plannedEndAt, timezone);
  return beforeEndDay ? 'PLAN_CHANGE' : 'OTHER';
}
