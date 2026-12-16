import { shiftTimesOverlap } from './shift-process-type';

const shift = (startTime: string, endTime: string) => ({ startTime, endTime });

describe('shiftTimesOverlap — 하루 중 같은 시각을 덮는가', () => {
  it('맞닿기만 하면 겹치지 않는다 — 주간 끝과 야간 시작이 같은 20:00', () => {
    expect(shiftTimesOverlap(shift('08:00:00', '20:00:00'), shift('20:00:00', '08:00:00'))).toBe(false);
  });

  it('자정을 넘는 교대는 새벽 쪽도 본다', () => {
    expect(shiftTimesOverlap(shift('19:30:00', '07:30:00'), shift('06:00:00', '07:00:00'))).toBe(true);
    expect(shiftTimesOverlap(shift('19:30:00', '07:30:00'), shift('07:30:00', '19:30:00'))).toBe(false);
  });

  it('자정을 넘는 교대 둘은 늘 자정에서 겹친다', () => {
    expect(shiftTimesOverlap(shift('22:00:00', '02:00:00'), shift('23:00:00', '01:00:00'))).toBe(true);
  });

  it('한쪽이 다른 쪽 안에 들거나 몇 초만 걸쳐도 겹친다', () => {
    expect(shiftTimesOverlap(shift('08:00:00', '20:00:00'), shift('12:00:00', '13:00:00'))).toBe(true);
    expect(shiftTimesOverlap(shift('08:00:00', '20:00:00'), shift('19:59:59', '23:00:00'))).toBe(true);
  });
});
