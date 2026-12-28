import { Prisma } from '@prisma/client';

import { ERROR_CODE, field, one } from '../../common/errors';
import { toDateString } from '../../common/master';
import { PLAN_CANCELLED_SQL } from './plan-quantity';

/**
 * 한 칸(라인·계획일·교대)에 계획을 여럿 두고 만드는 순서(`line_sequence_no`)로 줄 세운다(사용자 결정 2026-12-29 — 2026-12-02 「한 칸에 계획 하나」를 대신한다).
 * 순서가 빈 계획은 이 칸이 생기기 전 계획이라 순서 있는 계획보다 앞이고, 빈 계획끼리는 계획 id 순이다.
 * 번호는 이어지지 않아도 된다 — 계획이 빠져도 남은 번호를 당기지 않는다.
 * 살아 있는 계획 = 작성중·확정 전부에서 「W/O 가 모두 취소된 확정 계획」과 「취소된 ERP W/O 의 계획」만 뺀 것이다.
 * 그 판정이 W/O·ERP W/O 상태에 달려 있어 DB 유일 색인으로 적지 못한다 — 칸마다 트랜잭션 자물쇠를 잡고 번호를 준다.
 * ⛔ 자물쇠는 계획 행·ERP W/O 행 잠금 «뒤»에 잡는다. 자물쇠를 쥔 채 다른 계획 행을 고치지 않는다 — 그 행을 쥐고 자물쇠를 기다리는 쪽과 교착한다.
 */
export interface PlanSlot {
  lineId: bigint;
  planDate: Date;
  shiftId: bigint;
}

/** 라인과 교대가 다 있어야 칸이다 — 라인 없는 계획·교대 없는 옛 라인 계획은 순서가 없다. */
export function planSlotOf(plan: { lineId: bigint | null; planDate: Date; shiftId: bigint | null }): PlanSlot | null {
  return plan.lineId === null || plan.shiftId === null ? null : { lineId: plan.lineId, planDate: plan.planDate, shiftId: plan.shiftId };
}

export function sameSlot(a: PlanSlot | null, b: PlanSlot | null): boolean {
  if (a === null || b === null) return a === b;
  return a.lineId === b.lineId && a.shiftId === b.shiftId && a.planDate.getTime() === b.planDate.getTime();
}

/** 같은 칸 안의 앞뒤 — 음수면 `a` 가 앞이다. */
export function compareSequence(
  a: { line_sequence_no: number | null; production_plan_id: bigint },
  b: { line_sequence_no: number | null; production_plan_id: bigint },
): number {
  return (a.line_sequence_no ?? 0) - (b.line_sequence_no ?? 0) || Number(a.production_plan_id - b.production_plan_id);
}

export async function lockSlot(tx: Prisma.TransactionClient, slot: PlanSlot): Promise<void> {
  const key = `production-plan-slot:${String(slot.lineId)}:${toDateString(slot.planDate) as string}:${String(slot.shiftId)}`;
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))::text`;
}

/** 그 칸의 살아 있는 계획 — 차례는 정하지 않는다. */
export async function slotPlans(
  client: Prisma.TransactionClient,
  slot: PlanSlot,
  excludePlanIds: readonly bigint[],
): Promise<{ production_plan_id: bigint; plan_no: string; line_sequence_no: number | null }[]> {
  // 날짜는 문자열을 date 로 읽는다 — 시각이 낀 값을 넘기면 시간대 변환이 끼어든다(CLAUDE.md).
  return client.$queryRaw`
    SELECT p.production_plan_id, p.plan_no, p.line_sequence_no
      FROM planning.production_plan p
      JOIN planning.production_order o ON o.production_order_id = p.production_order_id
     WHERE p.planned_line_id = ${slot.lineId} AND p.plan_date = ${toDateString(slot.planDate) as string}::date AND p.planned_shift_id = ${slot.shiftId}
       AND NOT (p.production_plan_id = ANY(${[...excludePlanIds]}::bigint[]))
       AND o.status_code <> 'CANCELLED'
       AND NOT (p.status_code = 'CONFIRMED' AND ${PLAN_CANCELLED_SQL})`;
}

/**
 * 칸을 잠그고 그 칸에서 쓸 번호를 준다 — `requested` 가 없으면 맨 뒤다. 다른 살아 있는 계획이 쓰는 번호를 달라면 400.
 * `excludePlanIds` 는 자기 자신과, 같은 요청이 곧 다시 놓을 계획이다.
 */
export async function takeSequence(
  tx: Prisma.TransactionClient,
  slot: PlanSlot | null,
  excludePlanIds: readonly bigint[],
  requested?: number,
): Promise<number | null> {
  if (slot === null) {
    if (requested !== undefined) throw one(field('lineSequenceNo', ERROR_CODE.INVALID, '라인과 교대를 정한 계획만 순서를 정할 수 있습니다.'));
    return null;
  }
  await lockSlot(tx, slot);
  const others = await slotPlans(tx, slot, excludePlanIds);
  if (requested === undefined) {
    // 순서가 빈 옛 계획도 자리로 센다 — 그 뒤의 첫 계획이 1번이면 화면에서 먼저 만드는 계획으로 읽힌다.
    return Math.max(others.length, ...others.map((plan) => plan.line_sequence_no ?? 0)) + 1;
  }
  const holder = others.find((plan) => plan.line_sequence_no === requested);
  if (holder !== undefined) {
    throw one(field('lineSequenceNo', ERROR_CODE.UNIQUE_VIOLATION, `그 라인·날짜·교대의 ${requested}번째에는 이미 계획(${holder.plan_no})이 있습니다.`));
  }
  return requested;
}
