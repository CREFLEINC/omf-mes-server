import { Prisma } from '@prisma/client';

import { weeklyWorkingDays } from '../../app/policy/working-days';
import { localDate, zonedToUtc } from '../../planning/production-plan/plan-window';
import { issueWorkDate } from '../calendar/issue-work-date';

/** 도착 기한 = 생산일의 2근무일 전(사용자 결정 2026-12-21) — W/O 배포 부족 계산의 「채울 날」과 같다. */
export const ARRIVAL_WORK_DAYS = 2;

export interface ArrivalDeadline {
  requiredAt: Date;
  urgent: boolean;
}

interface WorkOrderTimes {
  plannedStartAt: Date;
  releasedAt: Date;
}

/**
 * W/O 자재가 생산창고에 와 있어야 하는 시각(사용자 결정 2026-12-26). 긴급은 «요청»이 아니라 W/O 를 배포한 때로 정한다 —
 * 제때 배포했는데 요청이 늦어진 것과 W/O 가 늦게 들어온 것을 화면이 나눠 보인다.
 * - 생산일 2근무일 전 0시(공장 현지) 전에 배포 → 그 0시, 긴급 아님
 * - 그 뒤 계획 시작 전에 배포 → 계획 시작, 긴급
 * - 계획 시작 뒤에 배포 → 요청한 시각, 긴급
 */
export function arrivalDeadline(workOrder: WorkOrderTimes, plant: { timezone: string; days: 5 | 6 }, requestedAt: Date): ArrivalDeadline {
  const onTime = zonedToUtc(issueWorkDate(localDate(workOrder.plannedStartAt, plant.timezone), plant.days, ARRIVAL_WORK_DAYS), '00:00:00', plant.timezone);
  if (workOrder.releasedAt < onTime) return { requiredAt: onTime, urgent: false };
  return { requiredAt: workOrder.releasedAt < workOrder.plannedStartAt ? workOrder.plannedStartAt : requestedAt, urgent: true };
}

/** 여러 W/O 를 묶은 요청 — 가장 이른 기한, 하나라도 긴급이면 긴급. */
export function earliestDeadline(deadlines: readonly ArrivalDeadline[]): ArrivalDeadline | null {
  if (deadlines.length === 0) return null;
  return {
    requiredAt: new Date(Math.min(...deadlines.map((deadline) => deadline.requiredAt.getTime()))),
    urgent: deadlines.some((deadline) => deadline.urgent),
  };
}

/** 한 공장 W/O 들의 도착 기한. 계획 시작이 없는 W/O 는 기한을 셈할 수 없어 뺀다. 배포 시각이 없으면 지금 배포하는 것으로 본다. */
export async function workOrderDeadlines(
  db: Prisma.TransactionClient,
  plantId: bigint,
  workOrderIds: readonly bigint[],
  requestedAt: Date,
): Promise<Map<bigint, ArrivalDeadline>> {
  const ids = [...new Set(workOrderIds)];
  if (ids.length === 0) return new Map();
  const [{ timezone_code: timezone }, rows] = await Promise.all([
    db.plant.findUniqueOrThrow({ where: { plant_id: plantId }, select: { timezone_code: true } }),
    db.work_order.findMany({ where: { work_order_id: { in: ids } }, select: { work_order_id: true, planned_start_at: true, released_at: true } }),
  ]);
  const days = await weeklyWorkingDays(db, plantId, localDate(requestedAt, timezone));
  return new Map(rows.flatMap((row) => (row.planned_start_at === null
    ? []
    : [[row.work_order_id, arrivalDeadline({ plannedStartAt: row.planned_start_at, releasedAt: row.released_at ?? requestedAt }, { timezone, days }, requestedAt)] as const])));
}
