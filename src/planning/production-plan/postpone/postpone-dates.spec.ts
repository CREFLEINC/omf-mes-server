import { PlanningCalendarDay } from '../../../core/calendar/working-day';
import { movedInstant, postponedDate } from './postpone-dates';

const days = (from: string, statuses: PlanningCalendarDay['statusCode'][]): PlanningCalendarDay[] =>
  statuses.map((statusCode, index) => ({
    date: new Date(new Date(`${from}T00:00:00.000Z`).getTime() + index * 86_400_000).toISOString().slice(0, 10),
    statusCode, sourceCode: 'WEEKLY_POLICY', workCalendarId: null, calendarCode: null, appliedProductionLineId: null,
    reasonCode: null, remarks: null, startTime: null, endTime: null, weeklyWorkingDays: 5,
  }));

describe('계획 밀기 날짜', () => {
  it('휴일은 건너뛰고 부분 가동일은 근무일로 센다', () => {
    const week = days('2027-03-02', ['WORKING', 'HOLIDAY', 'PARTIAL', 'HOLIDAY', 'HOLIDAY', 'WORKING']);

    expect([1, 2, 3].map((n) => postponedDate(week, n))).toEqual(['2027-03-02', '2027-03-04', '2027-03-07']);
  });

  it('세기 전에 판정 불가 날이 끼거나 날이 모자라면 정하지 않는다 — 다 센 뒤의 판정 불가는 상관없다', () => {
    const week = days('2027-03-02', ['WORKING', 'UNDETERMINED', 'WORKING']);

    expect([1, 2].map((n) => postponedDate(week, n))).toEqual(['2027-03-02', null]);
    expect(postponedDate(days('2027-03-02', ['WORKING', 'HOLIDAY']), 2)).toBeNull();
  });

  it('W/O 시각은 현지 날짜만 옮기고 현지 시각·밀리초는 그대로 둔다 — 자정을 넘긴 야간과 달이 바뀌는 날도', () => {
    // 하노이 2027-02-27 22:30:15.250 = UTC 15:30:15.250.
    const night = new Date('2027-02-27T15:30:15.250Z');

    expect(movedInstant(night, 2, 'Asia/Ho_Chi_Minh').toISOString()).toBe('2027-03-01T15:30:15.250Z');
    // 하노이 2027-02-28 01:00 = UTC 2027-02-27 18:00 — UTC 날짜가 아니라 현지 날짜로 센다.
    expect(movedInstant(new Date('2027-02-27T18:00:00.000Z'), 1, 'Asia/Ho_Chi_Minh').toISOString()).toBe('2027-02-28T18:00:00.000Z');
  });
});
