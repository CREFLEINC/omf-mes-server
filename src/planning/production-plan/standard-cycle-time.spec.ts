import { Prisma } from '@prisma/client';
import { cycleTimeCapacity, cycleTimeEstimate, exceedsWindow, standardCycleQty } from './standard-cycle-time';
import { shiftWindow } from './plan-window';

describe('standard cycle time in production planning', () => {
  const night = shiftWindow('2026-11-25', { startTime: '22:00:00', endTime: '06:00:00' }, 'Asia/Seoul');

  it('예상 소요시간은 소수 수량 그대로 계산하고, 창(야간 8시간)을 넘을 때만 넘는다고 본다 (사용자 2026-12-02)', () => {
    const estimate = cycleTimeEstimate(new Prisma.Decimal('120.5'), new Prisma.Decimal('120'));
    expect(estimate.expectedDurationSec).toBe(14460);
    expect(exceedsWindow(night, estimate.expectedDurationSec)).toBe(false);
    expect(exceedsWindow(night, 8 * 3600)).toBe(false);
    expect(exceedsWindow(night, 8 * 3600 + 0.001)).toBe(true);
  });

  it('C/T 가 없거나 0 이면 예상 소요시간이 없고 창을 넘지 않는다', () => {
    for (const value of [null, new Prisma.Decimal(0)]) {
      const estimate = cycleTimeEstimate(100, value);
      expect(estimate).toMatchObject({ expectedDurationSec: null, cycleTimeSource: 'UNSET' });
      expect(exceedsWindow(night, estimate.expectedDurationSec)).toBe(false);
    }
  });

  it('기준 수량 N 이면 예상 시간은 수량 × C/T ÷ N — 1개당 시간을 소수로 자르지 않는다 (사용자 2026-12-02)', () => {
    expect(cycleTimeEstimate(300, new Prisma.Decimal(10), 3)).toMatchObject({ standardCycleTimeSec: 10, standardCycleQty: 3, expectedDurationSec: 1000 });
    expect(cycleTimeEstimate(300, null, 3)).toMatchObject({ standardCycleQty: 3, expectedDurationSec: null, cycleTimeSource: 'UNSET' });
  });

  it('기준 수량은 금형이 필요한 공정의 사용 캐비티 — 금형이 필요 없거나 금형이 없으면 1', () => {
    expect(standardCycleQty(true, 3)).toBe(3);
    expect(standardCycleQty(false, 3)).toBe(1);
    expect(standardCycleQty(true, null)).toBe(1);
  });

  it('rounds the maximum quantity down at the quantity unit precision', () => {
    expect(cycleTimeCapacity(61, 12, 0)).toBe(5);
    expect(cycleTimeCapacity(61, 12, 2)).toBe(5.08);
    expect(cycleTimeCapacity(60, 12, 0)).toBe(5);
  });

  it('기준 수량을 곱한 뒤 C/T 로 나눈다 — 10초에 3개면 1시간에 1080개, 1개당 3.3333334초로 나누면 1079 로 틀린다 (사용자 2026-12-02)', () => {
    expect(cycleTimeCapacity(3600, 10, 0, 3)).toBe(1080);
    expect(cycleTimeCapacity(3600, 3.3333334, 0)).toBe(1079);
  });
});
