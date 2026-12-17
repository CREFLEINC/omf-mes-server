import { addDays, PlanningCalendarDay } from '../../../core/calendar/working-day';
import { localDate, zonedToUtc } from '../plan-window';

/** 근무일을 세며 볼 날 수 — 밀 근무일 수에 더해 긴 연휴(설 연휴 등)를 넘을 만큼. 넘으면 판정 불가로 본다. */
export const POSTPONE_SEARCH_EXTRA_DAYS = 60;

/**
 * 계획일 다음 날부터 세어 `workingDays` 번째 근무일(WORKING·PARTIAL). HOLIDAY 는 건너뛴다.
 * 그 앞에 판정 불가 날이 있거나 `days` 안에서 다 못 세면 null 이다 — 휴일로 보고 건너뛰면 쉬는 날에 계획이 앉을 수 있다.
 * `days` 는 계획일 다음 날부터 날짜 순이다.
 */
export function postponedDate(days: readonly PlanningCalendarDay[], workingDays: number): string | null {
  let counted = 0;
  for (const day of days) {
    if (day.statusCode === 'UNDETERMINED') return null;
    if (day.statusCode === 'HOLIDAY') continue;
    counted += 1;
    if (counted === workingDays) return day.date;
  }
  return null;
}

/** 그 순간을 공장 현지 날짜로 `days` 일 옮기되 현지 시각은 그대로 둔다. */
export function movedInstant(instant: Date, days: number, timezone: string): Date {
  const moved = zonedToUtc(addDays(localDate(instant, timezone), days), localTime(instant, timezone), timezone);
  return new Date(moved.getTime() + instant.getUTCMilliseconds());
}

function localTime(instant: Date, timezone: string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(instant);
}
