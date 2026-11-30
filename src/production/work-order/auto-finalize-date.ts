import { Prisma } from '@prisma/client';

import { PolicyCode, SCOPES, axisCandidates, winnerOf } from '../../app/policy/operation-policy-rules';
import { localDate } from '../../planning/production-plan/plan-window';

/** 공장 정책 — POP 마감일(현지) + n 일이 지난 다음 날 자동 최종 마감(피처 017 FR-022). 0 = 끔. */
export const AUTO_FINALIZE_DAYS_POLICY: PolicyCode = 'WORK_ORDER_AUTO_FINALIZE_DAYS';
/** 정책이 없는 공장의 일수(FR-022). */
export const DEFAULT_AUTO_FINALIZE_DAYS = 2;

/** `YYYY-MM-DD` 에 `days` 일을 더한다(달력 날짜 — 시간대와 무관하다). */
export function addDays(date: string, days: number): string {
  const at = new Date(`${date}T00:00:00.000Z`);
  at.setUTCDate(at.getUTCDate() + days);
  return at.toISOString().slice(0, 10);
}

/**
 * 자동 최종 마감 날짜(공장 현지) — 「`closed_at` 현지 날짜 + 일수 < 그날」이 처음 참인 날 = 마감일 + 일수 + 1.
 * 예: 11-27 POP 마감 · 일수 2 → 11-30. 일수 0(끔)이거나 마감 전이면 `null`.
 */
export function autoFinalizeOn(closedAt: Date | null, timezone: string, days: number): string | null {
  if (closedAt === null || days <= 0) return null;
  return addDays(localDate(closedAt, timezone), days + 1);
}

/** 그날 자동 최종 마감 대상인가 — 날짜 판정 하나(러너와 미리보기가 같은 함수를 쓴다). */
export function autoFinalizeDue(closedAt: Date | null, timezone: string, days: number, today: string): boolean {
  const on = autoFinalizeOn(closedAt, timezone, days);
  return on !== null && on <= today;
}

/** 공장의 자동 최종 마감 일수 — 운영 정책(공장 범위 · 같은 우선순위)의 숫자 값, 없으면 2. 음수·소수는 정수로 내린다. */
export async function autoFinalizeDays(
  db: Pick<Prisma.TransactionClient, 'operation_policy'>, plantId: bigint | null, onDate: string,
): Promise<number> {
  if (plantId === null) return DEFAULT_AUTO_FINALIZE_DAYS;
  const on = new Date(`${onDate}T00:00:00.000Z`);
  const scope = { plantId: Number(plantId) };
  const rows = await db.operation_policy.findMany({
    where: {
      policy_code: AUTO_FINALIZE_DAYS_POLICY,
      effective_from: { lte: on },
      AND: [
        { OR: [{ effective_to: null }, { effective_to: { gte: on } }] },
        ...SCOPES.map(({ column }) => ({ OR: [{ [column]: null }, ...axisCandidates(column, scope)] })),
      ],
    },
  });
  const value = winnerOf(rows)?.value_numeric;
  return value === null || value === undefined ? DEFAULT_AUTO_FINALIZE_DAYS : Math.max(0, Math.floor(Number(value)));
}
