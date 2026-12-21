import { Prisma } from '@prisma/client';

import { localToday } from './validation';

/**
 * 마감 3분류 판정. 조회(`WorkOrderProgress.completionJudgmentCode`)와 마감(PR ⑥ `:close` 본문
 * 검증)이 **같은 함수**를 쓴다 — 계약 ⌜조회와 마감이 다른 값을 내면 안 된다⌝.
 */
export type CompletionJudgment = 'UNDER' | 'NORMAL' | 'OVER';

/**
 * 「정상」의 폭. `app.operation_policy` 에 미달 경계용 policy_code 가 없어 읽을 키가 없다 —
 * 없는 키를 지어 읽는 것이 조용한 도출이므로 상수 한 자리에 보이게 둔다.
 * // 설계 미정 — 기존 미결 W-02-05 §8-1
 */
export const CLOSE_TOLERANCE = 0;

export function judgeCompletion(goodSum: Prisma.Decimal, orderQty: Prisma.Decimal): CompletionJudgment {
  const tolerance = new Prisma.Decimal(CLOSE_TOLERANCE);
  if (goodSum.lessThan(orderQty.minus(tolerance))) return 'UNDER';
  return goodSum.greaterThan(orderQty.plus(tolerance)) ? 'OVER' : 'NORMAL';
}

export type SuggestedVarianceReason = 'OVER_PRODUCTION' | 'PLAN_CHANGE' | 'OTHER';

/**
 * 마감 창이 미리 골라 둘 사유(사용자 결정 2026-12-21). 작업자가 바꿀 수 있고 `:close` 는 이 값으로 검증하지 않는다.
 * 미달은 공장 날짜로 가른다 — 계획 종료일 전에 접는 미달은 계획이 바뀐 것이고, 종료일을 넘겨 못 채운 원인은 서버가 모른다.
 * 현장은 중단 사유를 아직 적지 않아(2026-12-21 기록 0건) 그쪽에서 원인을 가져올 수 없다.
 */
export function suggestVarianceReason(
  judgment: CompletionJudgment,
  plannedEndAt: Date | null,
  now: Date,
  timezone: string | null,
): SuggestedVarianceReason | undefined {
  if (judgment === 'OVER') return 'OVER_PRODUCTION';
  if (judgment === 'NORMAL') return undefined;
  const beforeEndDay = plannedEndAt !== null && localToday(now, timezone) < localToday(plannedEndAt, timezone);
  return beforeEndDay ? 'PLAN_CHANGE' : 'OTHER';
}
