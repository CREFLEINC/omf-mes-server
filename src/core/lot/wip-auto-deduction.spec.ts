import { Prisma } from '@prisma/client';

import { wipAutoDeduction } from './wip-auto-deduction';

const d = (n: number) => new Prisma.Decimal(n);
const lot = (lotId: bigint, produced: number, consumedElsewhere = 0, adjusted?: number) =>
  ({ lotId, produced: d(produced), consumedElsewhere: d(consumedElsewhere), ...(adjusted === undefined ? {} : { adjusted: d(adjusted) }) });
const rows = (taken: { lotId: bigint; qty: Prisma.Decimal }[]) => taken.map((row) => [row.lotId, row.qty.toNumber()]);

describe('반제품 자동 차감 (피처 017 T040 · 검증 G-1)', () => {
  it('Q19·US6-3 실적 합 150 을 S1 100·S2 100 에 생산 순서로 → S1 100·S2 50', () => {
    expect(rows(wipAutoDeduction(d(150), [lot(1n, 100), lot(2n, 100)]))).toEqual([[1n, 100], [2n, 50]]);
  });

  it('LOT 마다 「실적 배분 합 − 다른 W/O 투입 − 조정」을 넘지 않는다', () => {
    expect(rows(wipAutoDeduction(d(150), [lot(1n, 100, 30), lot(2n, 100, 0, 20)]))).toEqual([[1n, 70], [2n, 80]]);
  });

  it('조정이 없으면 0 · 덜어 낼 LOT 이 모자라면 남는 실적은 버린다 · 0 인 LOT 은 빠진다', () => {
    expect(rows(wipAutoDeduction(d(500), [lot(1n, 100, 100), lot(2n, 100)]))).toEqual([[2n, 100]]);
    expect(rows(wipAutoDeduction(d(0), [lot(1n, 100)]))).toEqual([]);
  });
});
