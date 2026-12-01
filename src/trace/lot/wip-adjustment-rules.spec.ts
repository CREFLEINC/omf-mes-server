import { Prisma } from '@prisma/client';

import { wipAdjustmentError } from './wip-adjustment-rules';

const d = (n: number) => new Prisma.Decimal(n);
const q = (remaining: number, adjusted: number) => ({ remaining: d(remaining), adjusted: d(adjusted) });

describe('반제품 조정 규칙 (피처 018 FR-012 · R-7)', () => {
  it('FR-012 — 줄이기는 남은 수량까지(남은 40 에 −40 은 되고 −41 은 WIP_QTY_EXCEEDED)', () => {
    expect(wipAdjustmentError(d(-40), q(40, 0))).toBeNull();
    expect(wipAdjustmentError(d(-41), q(40, 0))).toEqual({ code: 'WIP_QTY_EXCEEDED', message: '남은 수량을 넘습니다 (남은 40)', limit: 40 });
  });

  it('조정 취소 대신 늘리기 — 누계 조정이 0 을 넘지 않는다(누계 −20 에 +20 은 되고 +21 은 WIP_ADJUST_OVER)', () => {
    expect(wipAdjustmentError(d(20), q(20, -20))).toBeNull();
    expect(wipAdjustmentError(d(21), q(20, -20))).toEqual({ code: 'WIP_ADJUST_OVER', message: '늘릴 수 있는 양을 넘습니다 (최대 20)', limit: 20 });
    expect(wipAdjustmentError(d(1), q(40, 0))).toMatchObject({ code: 'WIP_ADJUST_OVER', limit: 0 });
  });

  it('0 은 RANGE', () => {
    expect(wipAdjustmentError(d(0), q(40, 0))).toMatchObject({ code: 'RANGE' });
  });
});
