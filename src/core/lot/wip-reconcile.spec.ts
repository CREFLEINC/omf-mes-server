import { Prisma } from '@prisma/client';

import { isWipReconcileTarget, wipReconcileBlocker, wipReconcileOfInputs } from './wip-reconcile';

const d = (n: number) => new Prisma.Decimal(n);
const view = (r: ReturnType<typeof wipReconcileOfInputs>) =>
  ({ produced: r.producedQty.toNumber(), input: r.wipInputQty.toNumber(), shortage: r.shortageQty.toNumber(), unconvertible: r.unconvertible });

describe('반제품 대조 (피처 018 FR-005 · R-3)', () => {
  it('K-3 — 대상 = wipReconcile ∧ 연동 아님 ∧ 바로 앞 공정 있음(외주 아님)', () => {
    expect(isWipReconcileTarget({ wipReconcile: true, trackingSystem: false, hasSourceOperation: true })).toBe(true);
    expect(isWipReconcileTarget({ wipReconcile: false, trackingSystem: false, hasSourceOperation: true })).toBe(false);
    expect(isWipReconcileTarget({ wipReconcile: true, trackingSystem: true, hasSourceOperation: true })).toBe(false);
    expect(isWipReconcileTarget({ wipReconcile: true, trackingSystem: false, hasSourceOperation: false })).toBe(false);
  });

  it('FR-005·US2-1 — shortage = max(0, 실적 − 반제품 투입): 실적 75 · 투입 60 → 부족 15', () => {
    expect(view(wipReconcileOfInputs(d(75), [d(60)]))).toEqual({ produced: 75, input: 60, shortage: 15, unconvertible: false });
  });

  it('US2-4 — 넘침(투입 80 · 실적 75)은 부족 0 이고 막지 않는다', () => {
    const result = wipReconcileOfInputs(d(75), [d(50), d(30)]);
    expect(view(result)).toEqual({ produced: 75, input: 80, shortage: 0, unconvertible: false });
    expect(wipReconcileBlocker(true, result)).toBeNull();
  });

  it('FR-005 — 대상이고 부족이 있으면 WIP_INPUT_SHORTAGE 막힘, 대상이 아니면 숫자만 보이고 막지 않는다', () => {
    const result = wipReconcileOfInputs(d(75), [d(60)]);
    expect(wipReconcileBlocker(true, result)).toMatchObject({ code: 'WIP_INPUT_SHORTAGE', unconvertible: false });
    expect(wipReconcileBlocker(true, result)?.shortageQty.toNumber()).toBe(15);
    expect(wipReconcileBlocker(false, result)).toBeNull();
  });

  it('R-3 — 단위를 바꿀 수 없는 투입(null)이 있으면 그 양을 세지 않고 막는다(부족이 없어도)', () => {
    const result = wipReconcileOfInputs(d(75), [d(80), null]);
    expect(view(result)).toEqual({ produced: 75, input: 80, shortage: 0, unconvertible: true });
    expect(wipReconcileBlocker(true, result)).toMatchObject({ code: 'WIP_INPUT_SHORTAGE', unconvertible: true });
  });
});
