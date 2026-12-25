import { arrivalDeadline, earliestDeadline } from './arrival-deadline';

const HANOI = 'Asia/Ho_Chi_Minh';
const plant = { timezone: HANOI, days: 5 as const };
const at = (value: string) => new Date(`${value}+07:00`);

describe('자재 도착 기한 (사용자 결정 2026-12-26)', () => {
  // 월요일 10:00 생산 — 2근무일 전은 목요일이다.
  const plannedStartAt = at('2026-11-16T10:00:00');
  const requestedAt = at('2026-11-16T15:00:00');
  const of = (releasedAt: string) => arrivalDeadline({ plannedStartAt, releasedAt: at(releasedAt) }, plant, requestedAt);

  it.each([
    ['2근무일 전 0시 직전에 배포', '2026-11-11T23:59:59', '2026-11-12T00:00:00', false],
    ['2근무일 전 0시에 배포', '2026-11-12T00:00:00', '2026-11-16T10:00:00', true],
    ['계획 시작 직전에 배포', '2026-11-16T09:59:59', '2026-11-16T10:00:00', true],
    ['계획 시작에 배포', '2026-11-16T10:00:00', '2026-11-16T15:00:00', true],
  ])('%s', (_name, releasedAt, requiredAt, urgent) => {
    expect(of(releasedAt)).toEqual({ requiredAt: at(requiredAt), urgent });
  });

  it('생산일은 공장 현지 날짜다 — 자정을 갓 넘긴 계획 시작도 그날 생산이다', () => {
    const night = { plannedStartAt: at('2026-11-18T00:30:00'), releasedAt: at('2026-11-10T09:00:00') };
    expect(arrivalDeadline(night, plant, requestedAt)).toEqual({ requiredAt: at('2026-11-16T00:00:00'), urgent: false });
  });

  it('묶은 요청은 가장 이른 기한이고 하나라도 긴급이면 긴급이다 — W/O 가 없으면 기한이 없다', () => {
    const early = { requiredAt: at('2026-11-12T00:00:00'), urgent: false };
    const late = { requiredAt: at('2026-11-13T10:00:00'), urgent: true };
    expect(earliestDeadline([late, early])).toEqual({ requiredAt: early.requiredAt, urgent: true });
    expect(earliestDeadline([])).toBeNull();
  });
});
