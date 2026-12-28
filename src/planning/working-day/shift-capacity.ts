import { addDays } from '../../core/calendar/working-day';
import { ShiftTimes, dayStartOf, dayWindow, shiftWindow, zonedToUtc } from '../production-plan/plan-window';

/** 최대 수량을 셀 교대 — 휴식은 교대 안이고 서로 겹치지 않는다(`shift-break.ts` 가 저장 때 막았다). */
export interface CapacityShift extends ShiftTimes {
  breaks: readonly ShiftTimes[];
}

/** 부분 가동일(PARTIAL)의 가동 시각 — 그 날짜의 공장 현지 시각. 부분 가동일이 아니면 null. */
export type PartialHours = ShiftTimes | null;

/** UTC ms 의 [시작, 끝). */
type Span = readonly [number, number];

/**
 * 교대 하나의 일하는 구간 — 계획일의 그 교대 창(자정을 넘으면 다음 날 끝난다)에서 휴식을 뺀 것.
 * 휴식 시각이 교대 시작보다 이르면 자정을 넘은 다음 날이다 — 휴식이 교대 안이라는 저장 검사를 믿는다.
 */
function workSpans(planDate: string, timezone: string, shift: CapacityShift): Span[] {
  const window = shiftWindow(planDate, shift, timezone);
  const at = (time: string): number => zonedToUtc(time >= shift.startTime ? planDate : addDays(planDate, 1), time, timezone).getTime();
  return subtract([[window.plannedStartAt.getTime(), window.plannedEndAt.getTime()]], shift.breaks.map((item) => [at(item.startTime), at(item.endTime)] as const));
}

function partialSpan(planDate: string, timezone: string, partial: ShiftTimes): Span {
  return [zonedToUtc(planDate, partial.startTime, timezone).getTime(), zonedToUtc(planDate, partial.endTime, timezone).getTime()];
}

/**
 * 계획일 그 교대의 가동 초 = 교대 시간 − 휴식. 부분 가동일은 그날 가동 시각과 겹친 만큼만 센다(야간이 안 겹치면 0).
 * ⛔ 휴일·판정 불가도 교대 시간 그대로 — 휴일에 넣을지는 화면의 「휴일 포함」이 정한다(사용자 2026-12-02).
 */
export function shiftAvailableSeconds(planDate: string, timezone: string, shift: CapacityShift, partial: PartialHours): number {
  const spans = workSpans(planDate, timezone, shift);
  return seconds(partial === null ? spans : clip(spans, partialSpan(planDate, timezone, partial)));
}

/**
 * 하루의 가동 초 — 근무일 창(`dayStart` 부터 24시간) 안에서 교대마다 휴식을 뺀 구간의 합집합. 겹친 교대는 한 번만 센다.
 * 교대가 없는 공장은 24시간이다. 부분 가동일은 그날 가동 시각과 겹친 만큼만 센다.
 * `dayStart` 는 공장 전체의 가장 이른 교대 시작이다 — 공정 유형으로 좁힌 교대로 근무일을 다시 잡지 않는다(사용자 결정 2026-12-16).
 */
export function dayAvailableSeconds(
  planDate: string, timezone: string, shifts: readonly CapacityShift[], partial: PartialHours, dayStart = dayStartOf(shifts.map((shift) => shift.startTime)),
): number {
  const day = dayWindow(planDate, dayStart, timezone);
  const window: Span = [day.plannedStartAt.getTime(), day.plannedEndAt.getTime()];
  const spans = shifts.length === 0
    ? [window]
    : clip(union(shifts.flatMap((shift) => [...workSpans(addDays(planDate, -1), timezone, shift), ...workSpans(planDate, timezone, shift)])), window);
  return seconds(partial === null ? spans : clip(spans, partialSpan(planDate, timezone, partial)));
}

/**
 * 라인이 일하는 구간 — 날마다 교대에서 휴식을 뺀 것을 시각 순으로 이어 붙인다. 부분 가동일은 가동 시각과 겹친 만큼, 쉬는 날(`closed`)은 없다.
 * 교대가 없는 공장은 근무일 하루가 통째로 가동 시간이다(`dayAvailableSeconds` 와 같다).
 */
export function workingSpans(
  days: readonly { date: string; closed: boolean; partial: PartialHours }[], timezone: string, shifts: readonly CapacityShift[], dayStart: string,
): Span[] {
  return union(days.flatMap(({ date, closed, partial }) => {
    if (closed) return [];
    const day = dayWindow(date, dayStart, timezone);
    const spans = shifts.length === 0 ? [[day.plannedStartAt.getTime(), day.plannedEndAt.getTime()] as const] : shifts.flatMap((shift) => workSpans(date, timezone, shift));
    return partial === null ? spans : clip(spans, partialSpan(date, timezone, partial));
  }));
}

function union(spans: readonly Span[]): Span[] {
  const merged: [number, number][] = [];
  for (const [start, end] of [...spans].sort((left, right) => left[0] - right[0])) {
    const last = merged[merged.length - 1];
    if (last !== undefined && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

function clip(spans: readonly Span[], [from, to]: Span): Span[] {
  return spans.flatMap(([start, end]) => (Math.max(start, from) < Math.min(end, to) ? [[Math.max(start, from), Math.min(end, to)] as const] : []));
}

function subtract(spans: readonly Span[], cuts: readonly Span[]): Span[] {
  return cuts.reduce<Span[]>(
    (rest, [cutStart, cutEnd]) => rest.flatMap(([start, end]) => [
      ...(start < Math.min(end, cutStart) ? [[start, Math.min(end, cutStart)] as const] : []),
      ...(Math.max(start, cutEnd) < end ? [[Math.max(start, cutEnd), end] as const] : []),
    ]),
    [...spans],
  );
}

function seconds(spans: readonly Span[]): number {
  return spans.reduce((total, [start, end]) => total + (end - start), 0) / 1000;
}
