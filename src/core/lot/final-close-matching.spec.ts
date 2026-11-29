import { Prisma } from '@prisma/client';

import { MaterialGroup, ProducedLot, compareProductOrder, defectShares, matchFinalClose, sharesOf } from './final-close-matching';

const d = (n: number | string) => new Prisma.Decimal(n);
const A1 = 11n;
const A2 = 12n;
const P1 = 21n;
const P2 = 22n;
const group = (portions: [bigint, number][], method = 'FINAL_CLOSE_INPUT_ORDER'): MaterialGroup => ({
  itemId: 1n, uomId: 9n, methodCode: method, portions: portions.map(([lotId, qty]) => ({ lotId, qty: d(qty) })),
});
const products = (...rows: [bigint, number][]): ProducedLot[] => rows.map(([lotId, qty]) => ({ lotId, producedQty: d(qty) }));
/** [생산 LOT, 재료 LOT, 자재 양] — 비교하기 쉽게. */
const table = (groups: MaterialGroup[], lots: ProducedLot[]) =>
  matchFinalClose(groups, lots).map((m) => [m.productLotId, m.materialLotId, m.materialQty.toNumber()]);

describe('최종 마감 매칭 순수 함수 (피처 017 T015)', () => {
  it('Q2·US2-1·US2-3 쓴 양 200(A-LOT1 120 − 반납 20 · A-LOT2 100) → P1 ← A-LOT1 100, P2 ← A-LOT2 100', () => {
    expect(table([group([[A1, 100], [A2, 100]])], products([P1, 100], [P2, 100]))).toEqual([[P1, A1, 100], [P2, A2, 100]]);
  });

  it('Q2·US2-3 쓴 양 180(A-LOT1 100 · A-LOT2 80) → 몫 90·90 으로 P1 ← A-LOT1 90, P2 ← A-LOT1 10·A-LOT2 80', () => {
    expect(table([group([[A1, 100], [A2, 80]])], products([P1, 100], [P2, 100]))).toEqual([[P1, A1, 90], [P2, A1, 10], [P2, A2, 80]]);
  });

  it('Q3·US2-2 경계 LOT — A-LOT1 150 이 P1 100·P2 50 둘 다에 이어진다', () => {
    expect(table([group([[A1, 150]])], products([P1, 100], [P2, 50]))).toEqual([[P1, A1, 100], [P2, A1, 50]]);
  });

  it('같은 LOT 이 순서 두 군데 — 같은 생산 LOT 몫은 더해 한 줄', () => {
    expect(table([group([[A1, 60], [A2, 20], [A1, 20]])], products([P1, 100]))).toEqual([[P1, A1, 80], [P1, A2, 20]]);
  });

  it('쓴 양 0 이하 덩이는 빠진다 · 실적 없는 W/O(생산 LOT 없음·생산 0)는 0줄', () => {
    expect(table([group([[A1, 0], [A2, 50]])], products([P1, 10]))).toEqual([[P1, A2, 50]]);
    expect(table([group([[A1, 100]])], [])).toEqual([]);
    expect(table([group([[A1, 100]])], products([P1, 0]))).toEqual([]);
  });

  it('FR-017 끝수는 마지막 생산 LOT — LOT 별 매칭 합 = 쓴 양', () => {
    const lots = products([P1, 1], [P2, 2], [23n, 4]);
    const matches = matchFinalClose([group([[A1, 10]])], lots);
    expect(matches.reduce((acc, m) => acc.plus(m.materialQty), d(0)).toNumber()).toBe(10);
    expect(sharesOf(d(10), lots).map((share) => share.toString())).toEqual(['1.428571', '2.857143', '5.714286']);
  });

  it('매칭 줄은 방식·재료 단위·관여 생산 수량을 든다', () => {
    const [match] = matchFinalClose([group([[A1, 5]], 'FINAL_CLOSE_ISSUE_ORDER')], products([P1, 7]));
    expect(match).toMatchObject({ methodCode: 'FINAL_CLOSE_ISSUE_ORDER', materialUomId: 9n, materialItemId: 1n });
    expect(match.producedQty.toNumber()).toBe(7);
  });

  it('R-6 불량 몫 — 실적 불량을 그 실적 배분 LOT 에 양품 비례, 배분이 없으면 마지막 생산 LOT', () => {
    expect(defectShares(d(9), [{ lotId: P1, qty: d(60) }, { lotId: P2, qty: d(30) }], P2).map((s) => [s.lotId, s.qty.toNumber()]))
      .toEqual([[P1, 6], [P2, 3]]);
    expect(defectShares(d(5), [], P2).map((s) => [s.lotId, s.qty.toNumber()])).toEqual([[P2, 5]]);
    expect(defectShares(d(0), [{ lotId: P1, qty: d(1) }], P2)).toEqual([]);
  });

  it('FR-016 생산 순서 — 선발행 순번 → 첫 배분 시각 → LOT id', () => {
    const at = (iso: string) => new Date(iso);
    const keys = [
      { lotId: 5n, seq: null, firstAllocatedAt: at('2026-11-27T01:00:00Z') },
      { lotId: 4n, seq: 2, firstAllocatedAt: null },
      { lotId: 3n, seq: 1, firstAllocatedAt: null },
      { lotId: 2n, seq: null, firstAllocatedAt: at('2026-11-27T00:00:00Z') },
      { lotId: 1n, seq: null, firstAllocatedAt: at('2026-11-27T00:00:00Z') },
    ];
    expect([...keys].sort(compareProductOrder).map((key) => key.lotId)).toEqual([3n, 4n, 1n, 2n, 5n]);
  });
});
