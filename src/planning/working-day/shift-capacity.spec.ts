import { CapacityShift, dayAvailableSeconds, shiftAvailableSeconds } from './shift-capacity';

const HANOI = 'Asia/Ho_Chi_Minh';
const HOUR = 3600;

const DAY: CapacityShift = { startTime: '08:00:00', endTime: '20:00:00', breaks: [{ startTime: '12:00:00', endTime: '13:00:00' }] };
const NIGHT: CapacityShift = {
  startTime: '20:00:00',
  endTime: '08:00:00',
  breaks: [{ startTime: '23:30:00', endTime: '00:30:00' }, { startTime: '03:00:00', endTime: '03:30:00' }],
};

/** 자동 분배 교대별 최대 수량(사용자 2026-12-02) — 교대 시간에서 휴식을 빼고, 부분 가동일은 가동 시각과 겹친 만큼만 센다. */
describe('교대 가동 시간', () => {
  it('교대 가동 초는 휴식을 뺀다 — 자정을 넘는 야간의 23:30~00:30 휴식도 뺀다', () => {
    expect(shiftAvailableSeconds('2026-12-02', HANOI, DAY, null)).toBe(11 * HOUR);
    expect(shiftAvailableSeconds('2026-12-02', HANOI, NIGHT, null)).toBe(10.5 * HOUR);
  });

  it('부분 가동일은 그날 가동 시각과 겹친 만큼만 센다 — 주간은 휴식 뺀 겹친 시간, 야간은 0', () => {
    const partial = { startTime: '08:00:00', endTime: '14:00:00' };
    expect(shiftAvailableSeconds('2026-12-02', HANOI, DAY, partial)).toBe(5 * HOUR);
    expect(shiftAvailableSeconds('2026-12-02', HANOI, NIGHT, partial)).toBe(0);
    expect(dayAvailableSeconds('2026-12-02', HANOI, [DAY, NIGHT], partial)).toBe(5 * HOUR);
  });

  it('하루 값은 교대 합집합에서 휴식을 뺀다 — 겹친 교대는 한 번만, 다른 교대가 일하는 휴식은 빼지 않는다', () => {
    expect(dayAvailableSeconds('2026-12-02', HANOI, [DAY, NIGHT], null)).toBe(21.5 * HOUR);
    /* 18:00~06:00 교대가 주간의 18~20시와 겹친다 — 겹친 시간은 한 번. 12~13시 주간 휴식은 다른 교대가 없어 뺀다. */
    expect(dayAvailableSeconds('2026-12-02', HANOI, [DAY, { startTime: '18:00:00', endTime: '06:00:00', breaks: [] }], null)).toBe(21 * HOUR);
    /* 겹친 교대의 휴식은 다른 교대가 일하면 빼지 않는다. */
    const covering: CapacityShift = { startTime: '11:00:00', endTime: '14:00:00', breaks: [] };
    expect(dayAvailableSeconds('2026-12-02', HANOI, [DAY, covering], null)).toBe(12 * HOUR);
  });

  it('전날 시작한 야간이 근무일 창으로 넘어온 몫도 센다 · 교대가 없는 공장은 24시간', () => {
    const shifts: CapacityShift[] = [
      { startTime: '07:00:00', endTime: '08:00:00', breaks: [] },
      { startTime: '23:00:00', endTime: '10:00:00', breaks: [] },
    ];
    expect(dayAvailableSeconds('2026-11-25', 'Asia/Seoul', shifts, null)).toBe(11 * HOUR);
    expect(dayAvailableSeconds('2026-12-02', HANOI, [], null)).toBe(24 * HOUR);
  });
});
