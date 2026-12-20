import { NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { resolveWorkingDays } from '../../../app/policy/working-day-resolver';
import { ERROR_CODE } from '../../../common/errors';
import { toDateString } from '../../../common/master';
import { addDays, daysBetween } from '../../../core/calendar/working-day';
import { CONSUMPTION_STATUS } from '../../../production/material-consumption/material-consumption.constants';
import { CONSUMPTION_TYPE_CANCEL } from '../../../core/lot/counted-consumption';
import { startedByResultOnly, workOrdersWithResults } from '../../../production/work-order/live-inputs';
import { isPlanCancelled } from '../plan-quantity';
import { findSlotOccupant, LINE_SHIFT_OCCUPIED, slotKey, slotMessage } from '../plan-slot';
import { localDate, timeOfColumn } from '../plan-window';
import { movedInstant, POSTPONE_SEARCH_EXTRA_DAYS, postponedDate } from './postpone-dates';
import { occupancyBlockers } from './postpone-occupancy';

export const PLAN_DATE_UNDETERMINED = 'PLAN_DATE_UNDETERMINED';

/** 밀어도 되는 W/O 상태 — 그 밖(진행·중단·완료·마감)은 작업을 시작한 것이다. 취소된 W/O 는 옮기지 않는다. */
const NOT_STARTED = ['PLANNED', 'RELEASED', 'CANCELLED'];

export interface PostponeBlocker {
  planId: bigint | null;
  code: string;
  message: string;
}

/** 밀리는 W/O — 새 시각은 계획일이 옮긴 달력 일수만큼 같은 공장 현지 시각이다. */
export interface PostponeWorkOrder {
  row: {
    work_order_id: bigint;
    work_order_no: string;
    status_code: string;
    version_no: number;
    production_line_id: bigint | null;
    planned_equipment_id: bigint | null;
    planned_mold_id: bigint | null;
    work_order_resource_assignment: { resource_type_code: string; equipment_id: bigint | null; mold_id: bigint | null }[];
  };
  newStart: Date | null;
  newEnd: Date | null;
}

export interface PostponeMove {
  plan: PlanRow;
  fromDate: string;
  toDate: string | null;
  workOrders: PostponeWorkOrder[];
  materialIssued: boolean;
}

export interface PostponeStay {
  plan: PlanRow;
  planDate: string;
  reasonCode: 'WORK_STARTED' | 'MATERIAL_INPUT' | 'RESULT_RECORDED';
}

export interface PostponePlan {
  lineId: bigint | null;
  moves: PostponeMove[];
  stayed: PostponeStay[];
  blockers: PostponeBlocker[];
}

const workOrderSelect = {
  work_order_id: true, work_order_no: true, status_code: true, version_no: true, production_line_id: true,
  planned_start_at: true, planned_end_at: true, planned_equipment_id: true, planned_mold_id: true,
  work_order_resource_assignment: { select: { resource_type_code: true, equipment_id: true, mold_id: true } },
} as const;

const planSelect = {
  production_plan_id: true, plan_no: true, version_no: true, status_code: true, plan_date: true, planned_line_id: true, planned_shift_id: true,
  shift: { select: { start_time: true } },
  production_order: { select: {
    production_order_id: true, production_order_no: true, erp_order_no: true, status_code: true, due_date: true, plant_id: true,
    plant: { select: { timezone_code: true } }, item: { select: { item_id: true, item_code: true, item_name: true } },
  } },
  work_order: { select: workOrderSelect, orderBy: { work_order_id: 'asc' } },
} as const;

export type PlanRow = Prisma.production_planGetPayload<{ select: typeof planSelect }>;

const alive = (plan: PlanRow): boolean =>
  plan.production_order.status_code !== 'CANCELLED' &&
  !(plan.status_code === 'CONFIRMED' && isPlanCancelled(plan.work_order.map((work) => work.status_code)));

const shiftStart = (plan: PlanRow): string | null => (plan.shift === null ? null : timeOfColumn(plan.shift.start_time));

const locked = (plan: PlanRow, message: string): PostponePlan => ({
  lineId: plan.planned_line_id, moves: [], stayed: [], blockers: [{ planId: plan.production_plan_id, code: ERROR_CODE.STATE_LOCKED, message }],
});

/**
 * 계획 밀기의 판정 — 미리 보기와 밀기가 같은 판정을 쓴다(계약 `:preview-postpone`·`:postpone`). 저장하지 않고 잠그지 않는다.
 * 고른 계획이 막히면(STATE_LOCKED) 밀리는·제자리 계획을 셈하지 않는다.
 */
export async function planPostpone(client: Prisma.TransactionClient, planId: bigint, workingDays: number, now = new Date()): Promise<PostponePlan> {
  const chosen = await client.production_plan.findUnique({ where: { production_plan_id: planId }, select: planSelect });
  if (chosen === null) throw new NotFoundException('없는 생산계획입니다.');
  if (!alive(chosen)) return locked(chosen, '취소된 계획은 밀 수 없습니다.');
  const lineId = chosen.planned_line_id;
  const start = shiftStart(chosen);
  if (lineId === null || start === null) return locked(chosen, '라인과 교대를 정한 계획만 밀 수 있습니다.');

  const fromDate = toDateString(chosen.plan_date) as string;
  const rows = await client.production_plan.findMany({
    where: { planned_line_id: lineId, plan_date: { gte: chosen.plan_date } },
    select: planSelect,
    orderBy: [{ plan_date: 'asc' }, { production_plan_id: 'asc' }],
  });
  const later = rows
    .filter((row) => alive(row) && (row.production_plan_id === planId || toDateString(row.plan_date) !== fromDate || (shiftStart(row) ?? '') >= start))
    .sort((a, b) => Number(b.production_plan_id === planId) - Number(a.production_plan_id === planId) ||
      a.plan_date.getTime() - b.plan_date.getTime() || (shiftStart(a) ?? '').localeCompare(shiftStart(b) ?? '') ||
      Number(a.production_plan_id - b.production_plan_id));

  const reasons = await stayReasons(client, later);
  const chosenReason = reasons.get(planId);
  if (chosenReason === 'WORK_STARTED') return locked(chosen, '작업을 시작한 작업지시가 있어 계획을 밀 수 없습니다. 작업 시작을 먼저 취소하세요.');
  if (chosenReason === 'MATERIAL_INPUT') return locked(chosen, '투입한 자재가 있어 계획을 밀 수 없습니다. 투입을 먼저 취소하세요.');
  if (chosenReason === 'RESULT_RECORDED') return locked(chosen, '실적이 있는 작업지시가 있어 계획을 밀 수 없습니다.');
  const stayed = later.flatMap((plan) => {
    const reasonCode = reasons.get(plan.production_plan_id);
    return reasonCode === undefined ? [] : [{ plan, planDate: toDateString(plan.plan_date) as string, reasonCode }];
  });
  const moving = later.filter((plan) => !reasons.has(plan.production_plan_id));

  const timezone = chosen.production_order.plant.timezone_code;
  const days = await resolveWorkingDays(client, moving.map((plan) => {
    const from = toDateString(plan.plan_date) as string;
    return { plantId: plan.production_order.plant_id, lineId, from: addDays(from, 1), to: addDays(from, workingDays + POSTPONE_SEARCH_EXTRA_DAYS) };
  }));
  const issued = await issuedWorkOrders(client, moving.flatMap((plan) => plan.work_order.map((work) => work.work_order_id)));
  const moves = moving.map((plan, index): PostponeMove => {
    const from = toDateString(plan.plan_date) as string;
    const toDate = postponedDate(days[index], workingDays);
    const shift = toDate === null ? 0 : daysBetween(from, toDate) - 1;
    const workOrders = plan.work_order.filter((work) => work.status_code !== 'CANCELLED').map((work): PostponeWorkOrder => ({
      row: work,
      newStart: work.planned_start_at === null ? null : movedInstant(work.planned_start_at, shift, timezone),
      newEnd: work.planned_end_at === null ? null : movedInstant(work.planned_end_at, shift, timezone),
    }));
    return { plan, fromDate: from, toDate, workOrders, materialIssued: workOrders.some((work) => issued.has(work.row.work_order_id)) };
  });

  const today = localDate(now, timezone);
  const blockers: PostponeBlocker[] = [];
  for (const move of moves) {
    const planNo = move.plan.plan_no;
    if (move.toDate === null) {
      blockers.push({ planId: move.plan.production_plan_id, code: PLAN_DATE_UNDETERMINED,
        message: `계획(${planNo})의 ${move.fromDate} 뒤로 근무일을 판정할 수 없는 날이 있습니다. 근무 캘린더나 공장 근무일 정책을 확인하세요.` });
    } else if (move.toDate < today) {
      blockers.push({ planId: move.plan.production_plan_id, code: ERROR_CODE.RANGE,
        message: `계획(${planNo})의 밀린 계획일 ${move.toDate} 이 오늘(${today})보다 앞입니다. 밀 근무일을 늘리세요.` });
    }
  }
  blockers.push(...await slotBlockers(client, lineId, moves), ...await occupancyBlockers(client, moves));
  return { lineId, moves, stayed, blockers };
}

/** 제자리에 둘 계획과 까닭 — 작업을 시작한 W/O 가 있거나, 배포된 W/O 에 취소하지 않은 투입이나 실적이 있다. */
async function stayReasons(client: Prisma.TransactionClient, plans: readonly PlanRow[]): Promise<Map<bigint, PostponeStay['reasonCode']>> {
  const reasons = new Map<bigint, PostponeStay['reasonCode']>();
  const byResult = await startedByResultOnly(client, plans.flatMap((plan) => plan.work_order.map((work) => work.work_order_id)));
  for (const plan of plans) {
    if (plan.work_order.some((work) => !NOT_STARTED.includes(work.status_code) && !byResult.has(work.work_order_id))) reasons.set(plan.production_plan_id, 'WORK_STARTED');
  }
  const released = plans.flatMap((plan) => plan.work_order
    .filter((work) => work.status_code === 'RELEASED' || byResult.has(work.work_order_id)).map((work) => ({ plan, work })));
  if (released.length === 0) return reasons;
  const ids = released.map(({ work }) => work.work_order_id);
  const inputs = await client.material_consumption.groupBy({
    by: ['work_order_id'],
    where: { work_order_id: { in: ids }, status_code: CONSUMPTION_STATUS, NOT: { consumption_type_code: CONSUMPTION_TYPE_CANCEL } },
  });
  const input = new Set(inputs.map((row) => row.work_order_id));
  const results = await workOrdersWithResults(client, ids);
  for (const { plan, work } of released) {
    if (input.has(work.work_order_id) && !reasons.has(plan.production_plan_id)) reasons.set(plan.production_plan_id, 'MATERIAL_INPUT');
  }
  for (const { plan, work } of released) {
    if (results.has(work.work_order_id) && !reasons.has(plan.production_plan_id)) reasons.set(plan.production_plan_id, 'RESULT_RECORDED');
  }
  return reasons;
}

/** 피킹·출고가 시작된 출고 요청이 있는 W/O. */
async function issuedWorkOrders(client: Prisma.TransactionClient, workOrderIds: bigint[]): Promise<Set<bigint>> {
  if (workOrderIds.length === 0) return new Set();
  const requests = await client.material_issue_request.findMany({
    where: { work_order_id: { in: workOrderIds }, status_code: { not: 'CANCELLED' }, material_issue_request_line: { some: { OR: [
      { issued_qty: { gt: 0 } },
      { picking_line: { some: { picked_qty: { gt: 0 }, picking_order: { status_code: { not: 'CANCELLED' } } } } },
    ] } } },
    select: { work_order_id: true },
  });
  return new Set(requests.map((request) => request.work_order_id as bigint));
}

/** 새 칸 — 밀리지 않는 살아 있는 계획(제자리 계획 포함)과 겹치거나, 밀린 계획끼리 같은 칸에 닿으면 막는다. */
async function slotBlockers(client: Prisma.TransactionClient, lineId: bigint, moves: readonly PostponeMove[]): Promise<PostponeBlocker[]> {
  const blockers: PostponeBlocker[] = [];
  const movingIds = moves.map((move) => move.plan.production_plan_id);
  const taken = new Map<string, PostponeMove>();
  for (const move of moves) {
    if (move.toDate === null || move.plan.planned_shift_id === null) continue;
    const slot = { lineId, planDate: new Date(`${move.toDate}T00:00:00.000Z`), shiftId: move.plan.planned_shift_id };
    const planId = move.plan.production_plan_id;
    const twin = taken.get(slotKey(slot));
    if (twin !== undefined) {
      blockers.push({ planId, code: LINE_SHIFT_OCCUPIED, message: slotMessage(twin.plan) });
      continue;
    }
    taken.set(slotKey(slot), move);
    const occupant = await findSlotOccupant(client, slot, movingIds);
    if (occupant !== null) blockers.push({ planId, code: LINE_SHIFT_OCCUPIED, message: slotMessage(occupant) });
  }
  return blockers;
}
