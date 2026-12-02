import { Prisma } from '@prisma/client';

import { ConflictException } from '../../common/errors';
import { toDateString } from '../../common/master';
import { PLAN_CANCELLED_SQL } from './plan-quantity';

/**
 * 한 칸(라인·계획일·교대)에 살아 있는 계획은 하나다(사용자 2026-12-02).
 * 살아 있는 계획 = 작성중·확정 전부에서 「W/O 가 모두 취소된 확정 계획」과 「취소된 ERP W/O 의 계획」만 뺀 것이다.
 * 그 판정이 W/O·ERP W/O 상태에 달려 있어 DB 유일 색인으로 적지 못한다 — 칸마다 트랜잭션 자물쇠를 잡고 읽어서 막는다.
 * ⛔ 자물쇠는 계획 행·ERP W/O 행 잠금 «뒤»에 잡는다(등록·수정·확정·계획 제안 확정 모두 같다) — 순서가 갈리면 교착한다.
 * 이미 겹쳐 있던 옛 계획은 건드리지 않는다 — 새로 넣기·칸을 바꾸는 수정·확정 때만 본다.
 */
export const LINE_SHIFT_OCCUPIED = 'LINE_SHIFT_OCCUPIED';

export interface PlanSlot {
  lineId: bigint;
  planDate: Date;
  shiftId: bigint;
}

export interface SlotOccupant {
  production_plan_id: bigint;
  plan_no: string;
  production_order_id: bigint;
  production_order_no: string;
  erp_order_no: string | null;
}

/** 라인과 교대가 다 있어야 칸이다 — 라인 없는 계획·교대 없는 옛 라인 계획은 칸을 차지하지 않는다. */
export function planSlotOf(plan: { lineId: bigint | null; planDate: Date; shiftId: bigint | null }): PlanSlot | null {
  return plan.lineId === null || plan.shiftId === null ? null : { lineId: plan.lineId, planDate: plan.planDate, shiftId: plan.shiftId };
}

export function sameSlot(a: PlanSlot | null, b: PlanSlot | null): boolean {
  if (a === null || b === null) return a === b;
  return a.lineId === b.lineId && a.shiftId === b.shiftId && a.planDate.getTime() === b.planDate.getTime();
}

export function slotKey(slot: PlanSlot): string {
  return `${String(slot.lineId)}:${toDateString(slot.planDate) as string}:${String(slot.shiftId)}`;
}

/** 그 칸의 살아 있는 계획 하나(가장 먼저 만든 것) — `excludePlanIds` 는 자기 자신이나 같은 요청이 고치·지우는 계획이다. 잠그지 않는다. */
export async function findSlotOccupant(client: Prisma.TransactionClient, slot: PlanSlot, excludePlanIds: readonly bigint[]): Promise<SlotOccupant | null> {
  // 날짜는 문자열을 date 로 읽는다 — 시각이 낀 값을 넘기면 시간대 변환이 끼어든다(CLAUDE.md).
  const [occupant] = await client.$queryRaw<SlotOccupant[]>`
    SELECT p.production_plan_id, p.plan_no, o.production_order_id, o.production_order_no, o.erp_order_no
      FROM planning.production_plan p
      JOIN planning.production_order o ON o.production_order_id = p.production_order_id
     WHERE p.planned_line_id = ${slot.lineId} AND p.plan_date = ${toDateString(slot.planDate) as string}::date AND p.planned_shift_id = ${slot.shiftId}
       AND NOT (p.production_plan_id = ANY(${[...excludePlanIds]}::bigint[]))
       AND o.status_code <> 'CANCELLED'
       AND NOT (p.status_code = 'CONFIRMED' AND ${PLAN_CANCELLED_SQL})
     ORDER BY p.production_plan_id
     LIMIT 1`;
  return occupant ?? null;
}

/** 계약 `ProductionConflictResponse.meta` — 겹친 칸과 먼저 있는 계획. `field` 는 그 칸을 고를 본문 칸이다. */
export function slotMeta(slot: PlanSlot, occupant: SlotOccupant, field = 'plannedShiftId'): Record<string, number | string> {
  return {
    field,
    productionLineId: Number(slot.lineId),
    planDate: toDateString(slot.planDate) as string,
    shiftId: Number(slot.shiftId),
    productionPlanId: Number(occupant.production_plan_id),
    planNo: occupant.plan_no,
    productionOrderId: Number(occupant.production_order_id),
    productionOrderNo: occupant.production_order_no,
    ...(occupant.erp_order_no === null ? {} : { erpOrderNo: occupant.erp_order_no }),
  };
}

export function slotMessage(occupant: Pick<SlotOccupant, 'plan_no'>): string {
  return `그 라인·날짜·교대에는 이미 계획(${occupant.plan_no})이 있습니다. 다른 교대나 날짜를 고르세요.`;
}

/** 칸을 잠그고 본다. `selfPlanId` 는 그 칸에 이미 앉아 있는 자기 자신(확정)을 빼려고 준다. */
export async function assertSlotFree(tx: Prisma.TransactionClient, slot: PlanSlot | null, selfPlanId: bigint | null): Promise<void> {
  if (slot === null) return;
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`production-plan-slot:${slotKey(slot)}`}, 0))::text`;
  const occupant = await findSlotOccupant(tx, slot, selfPlanId === null ? [] : [selfPlanId]);
  if (occupant === null) return;
  throw new ConflictException('user', slotMessage(occupant), { code: LINE_SHIFT_OCCUPIED, meta: slotMeta(slot, occupant) });
}
