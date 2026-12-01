import { Prisma } from '@prisma/client';

import { wipAutoDeduction } from './wip-auto-deduction';

const d = (n: number) => new Prisma.Decimal(n);
const lot = (lotId: bigint, remaining: number) => ({ lotId, remaining: d(remaining) });
const rows = (taken: { lotId: bigint; qty: Prisma.Decimal }[]) => taken.map((row) => [row.lotId, row.qty.toNumber()]);

describe('반제품 옛 자동 연결 (피처 017 T040 · 검증 G-1 · 018 R-1)', () => {
  it('Q19·US6-3 실적 합 150 을 S1 100·S2 100 에 생산 순서로 → S1 100·S2 50', () => {
    expect(rows(wipAutoDeduction(d(150), [lot(1n, 100), lot(2n, 100)]))).toEqual([[1n, 100], [2n, 50]]);
  });

  it('018 R-1·SC-008 — LOT 마다 상한은 남은 수량(실적 − 투입 − 옛 자동 연결 + 조정)이다', () => {
    expect(rows(wipAutoDeduction(d(150), [lot(1n, 70), lot(2n, 80)]))).toEqual([[1n, 70], [2n, 80]]);
  });

  it('덜어 낼 LOT 이 모자라면 남는 실적은 버린다 · 0 인 LOT 은 빠진다 · 음수 남은은 0 으로 본다', () => {
    expect(rows(wipAutoDeduction(d(500), [lot(1n, 0), lot(2n, 100)]))).toEqual([[2n, 100]]);
    expect(rows(wipAutoDeduction(d(10), [lot(1n, -5), lot(2n, 100)]))).toEqual([[2n, 10]]);
    expect(rows(wipAutoDeduction(d(0), [lot(1n, 100)]))).toEqual([]);
  });
});
