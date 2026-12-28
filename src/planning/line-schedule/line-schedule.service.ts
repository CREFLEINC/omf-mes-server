import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { resolveWorkingDays } from '../../app/policy/working-day-resolver';
import { ERROR_CODE, field, one } from '../../common/errors';
import { daysBetween } from '../../core/calendar/working-day';
import { PrismaService } from '../../prisma/prisma.service';
import { addDays, dayStartOf, localDate } from '../production-plan/plan-window';
import { plantScopeFor } from '../production-order/production-order-scope';
import { workingSpans } from '../working-day/shift-capacity';
import { capacityShifts } from '../working-day/working-day-resolve';
import { shiftsForProcessTypes } from '../../mdm/shift/shift-process-type';
import { LinePlan, STALE_DAYS, ScheduledLine, readLines } from './line-schedule-reader';
import { ScheduledPlan, Span, plannedLine, scheduleLine } from './schedule';

export interface LineScheduleQuery {
  plantId: number;
  plannedLineId?: number;
  planDateFrom: string;
  planDateTo: string;
}

const MAX_DAYS = 31;
/** 마지막 계획일(또는 오늘) 뒤로 이만큼까지 가동 시간을 찾는다. 그래도 못 끝내면 끝을 모른다고 답한다. */
const HORIZON_DAYS = 31;

export type LineSchedules = Awaited<ReturnType<LineScheduleService['read']>>;

/** 라인마다 만드는 차례대로 예상 시작·종료 시각을 낸다(사용자 결정 2026-12-29) — 읽을 때마다 다시 계산하고 저장하지 않는다. */
@Injectable()
export class LineScheduleService {
  constructor(private readonly prisma: PrismaService) {}

  async read(query: LineScheduleQuery, actorUserId: number, now: Date = new Date()) {
    const { planDateFrom: from, planDateTo: to } = query;
    if (from > to) throw one(field('planDateTo', ERROR_CODE.RANGE, '종료일이 시작일보다 앞입니다.'));
    if (daysBetween(from, to) > MAX_DAYS) throw one(field('planDateTo', ERROR_CODE.RANGE, `기간은 ${MAX_DAYS}일 이하로 나눠 물으세요.`));
    const plantId = BigInt(query.plantId);
    const lineId = query.plannedLineId === undefined ? null : BigInt(query.plannedLineId);
    const plant = await this.prisma.plant.findUnique({ where: { plant_id: plantId }, select: { timezone_code: true } });
    if (plant === null) throw one(field('plantId', ERROR_CODE.INVALID, '없는 공장입니다.'));
    await plantScopeFor(this.prisma, actorUserId, query.plantId);
    if (lineId !== null && (await this.prisma.production_line.count({ where: { production_line_id: lineId, plant_id: plantId } })) === 0) {
      throw one(field('plannedLineId', ERROR_CODE.INVALID, '그 공장의 생산 라인이 아닙니다.'));
    }

    const today = localDate(now, plant.timezone_code);
    // 야간은 다음 날 끝나므로 하루 더 앞에서부터 센다.
    const recent = addDays(today, -STALE_DAYS - 1);
    const countFrom = from < recent ? from : recent;
    const countTo = to > today ? to : today;
    const lines = await readLines(this.prisma, { plantId, timezone: plant.timezone_code }, lineId, { from, to, countFrom, countTo }, now);
    const spansOf = await lineSpans(this.prisma, plantId, plant.timezone_code, lines, addDays(countFrom, -1), addDays(countTo, HORIZON_DAYS));
    return {
      calculatedAt: now.toISOString(),
      items: lines.map((line) => {
        const spans = spansOf(line);
        const planned = plannedLine(line.plans, spans, line.previous);
        const expected = scheduleLine(line.plans, spans, line.previous, now.getTime());
        return {
          productionLineId: Number(line.lineId),
          expectedStopPct: line.stopPct,
          plans: line.plans.flatMap((plan, index) => (plan.asked ? [planView(plan, planned[index], expected[index])] : [])),
        };
      }),
    };
  }
}

/** 라인마다 가동 구간 — 휴일은 쉬되, 사람이 계획을 세운 휴일은 일하는 날로 본다. 달력과 교대가 같은 라인은 한 번만 만든다. */
async function lineSpans(
  client: Prisma.TransactionClient, plantId: bigint, timezone: string, lines: readonly ScheduledLine[], from: string, to: string,
): Promise<(line: ScheduledLine) => Span[]> {
  const [calendars, shiftsByPlant] = await Promise.all([
    resolveWorkingDays(client, lines.map((line) => ({ plantId, lineId: line.lineId, from, to }))),
    capacityShifts(client, [plantId]),
  ]);
  const plantShifts = shiftsByPlant.get(plantId) ?? [];
  const dayStart = dayStartOf(plantShifts.map((shift) => shift.startTime));
  const daysOf = new Map(lines.map((line, index) => {
    const plannedDates = new Set(line.plans.map((plan) => plan.row.plan_date));
    return [line, calendars[index].map((day) => ({
      date: day.date,
      closed: day.statusCode === 'HOLIDAY' && !plannedDates.has(day.date),
      partial: day.statusCode === 'PARTIAL' && day.startTime !== null && day.endTime !== null ? { startTime: day.startTime, endTime: day.endTime } : null,
    }))];
  }));
  const made = new Map<string, Span[]>();
  return (line) => {
    const days = daysOf.get(line) ?? [];
    const key = JSON.stringify([line.processTypes, days.filter((day) => day.closed || day.partial !== null)]);
    const spans = made.get(key) ?? workingSpans(days, timezone, shiftsForProcessTypes(plantShifts, line.processTypes), dayStart);
    made.set(key, spans);
    return spans;
  };
}

const at = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

function planView(plan: LinePlan, planned: ScheduledPlan, expected: ScheduledPlan) {
  return {
    productionPlanId: Number(plan.row.production_plan_id),
    planNo: plan.row.plan_no,
    itemId: Number(plan.itemId),
    planDate: plan.row.plan_date,
    plannedShiftId: Number(plan.row.planned_shift_id),
    lineSequenceNo: plan.row.line_sequence_no,
    progressCode: plan.finished ? 'FINISHED' as const : plan.started ? 'IN_PROGRESS' as const : 'NOT_STARTED' as const,
    isStale: plan.stale,
    remainingQty: plan.remainingQty,
    plannedStartAt: at(planned.startAt),
    plannedEndAt: at(planned.endAt),
    setupMinutes: expected.setupMinutes,
    expectedSetupStartAt: at(expected.setupStartAt),
    expectedStartAt: at(expected.startAt),
    expectedEndAt: at(expected.endAt),
    delayMinutes: expected.endAt === null || planned.endAt === null ? null : Math.max(0, Math.round((expected.endAt - planned.endAt) / 60_000)),
    exceedsShift: expected.endAt === null ? null : expected.endAt > plan.windowEnd,
  };
}
