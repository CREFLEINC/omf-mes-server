import { addDays, autoFinalizeDue, autoFinalizeOn } from './auto-finalize-date';

const HANOI = 'Asia/Ho_Chi_Minh';

describe('자동 최종 마감 날짜 판정 (피처 017 T035)', () => {
  it('Q16·US5-1 「closed_at 현지 날짜 + 일수 < 오늘 현지 날짜」 — 11-27 + 2 → 11-29 아님·11-30 맞음', () => {
    const closedAt = new Date('2026-11-27T03:00:00.000Z');
    expect(autoFinalizeOn(closedAt, HANOI, 2)).toBe('2026-11-30');
    expect(autoFinalizeDue(closedAt, HANOI, 2, '2026-11-29')).toBe(false);
    expect(autoFinalizeDue(closedAt, HANOI, 2, '2026-11-30')).toBe(true);
    expect(autoFinalizeDue(closedAt, HANOI, 2, '2026-12-01')).toBe(true);
  });

  it('Q16·US5-2 일수 0 은 끔 · 마감 전이면 날짜가 없다', () => {
    expect(autoFinalizeOn(new Date('2026-11-27T03:00:00.000Z'), HANOI, 0)).toBeNull();
    expect(autoFinalizeDue(new Date('2026-11-27T03:00:00.000Z'), HANOI, 0, '2027-01-01')).toBe(false);
    expect(autoFinalizeOn(null, HANOI, 2)).toBeNull();
  });

  it('시간대 경계 — UTC 17시 전후(하노이 자정)로 현지 마감일이 갈린다', () => {
    expect(autoFinalizeOn(new Date('2026-11-27T16:59:00.000Z'), HANOI, 2)).toBe('2026-11-30');
    expect(autoFinalizeOn(new Date('2026-11-27T17:00:00.000Z'), HANOI, 2)).toBe('2026-12-01');
  });

  it('달력 날짜 더하기 — 달·해를 넘는다', () => {
    expect(addDays('2026-11-29', 3)).toBe('2026-12-02');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
  });
});
