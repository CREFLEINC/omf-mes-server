import { Prisma } from '@prisma/client';

import { Convert, SourceRow, inputMaterials, issueMaterials, producedLots } from './final-close-sources';

const d = (n: number) => new Prisma.Decimal(n);
const EA = 1n;
const BOX = 2n;
const SH = 3n;
const ITEM = 7n;
let id = 0n;
const row = (lotId: bigint, qty: number, at: string, uomId = EA, lotUomId = EA): SourceRow => {
  id += 1n;
  return { id, itemId: ITEM, lotId, lotNo: `L${lotId}`, lotUomId, qty: d(qty), uomId, at: new Date(`2026-11-27T${at}:00.000Z`) };
};
/** BOX → EA 만 환산된다(1 BOX = 10 EA). */
const convert: Convert = (_item, qty, from, to) => (from === BOX && to === EA ? qty.times(10) : null);
const portions = (m: { portions: { lotId: bigint; qty: Prisma.Decimal }[] }) => m.portions.map((p) => [p.lotId, p.qty.toNumber()]);

describe('최종 마감 재료 모으기 (피처 017 T015)', () => {
  it('Q2 스캔 사용 — A-LOT1 120·A-LOT2 100, A-LOT1 출고 120·반납 20 → 쓴 양 100·100, 투입 스캔 순서', () => {
    const [m] = inputMaterials([row(1n, 120, '01:00'), row(2n, 100, '02:00')], [row(1n, 120, '00:30')], new Map([[1n, d(20)]]), convert);
    expect(portions(m)).toEqual([[1n, 100], [2n, 100]]);
    expect([m.issueQty, m.inputQty, m.returnQty, m.usedQty].map((v) => v?.toNumber())).toEqual([120, 220, 20, 200]);
    expect(m).toMatchObject({ source: 'INPUT', unconvertibleLotNos: [] });
  });

  it('G-9 그 W/O 로 출고되지 않은 LOT 은 투입 스캔 그대로 · 쓴 양이 줄면 뒤 덩이부터 줄인다', () => {
    const [m] = inputMaterials([row(1n, 50, '01:00'), row(1n, 50, '03:00'), row(2n, 30, '02:00')], [row(1n, 80, '00:10')], new Map(), convert);
    expect(portions(m)).toEqual([[1n, 50], [2n, 30], [1n, 30]]);
  });

  it('H1 단위 맞추기 — 투입 단위 = LOT 단위 / BOX→EA 환산 / 환산 안 되는 LOT 은 매칭에서 빼고 「환산 불가」', () => {
    const [m] = inputMaterials([row(1n, 5, '01:00', EA), row(2n, 2, '02:00', BOX), row(3n, 4, '03:00', SH)], [], new Map(), convert);
    expect(portions(m)).toEqual([[1n, 5], [2n, 20]]);
    expect(m.unconvertibleLotNos).toEqual(['L3']);
    expect(m.usedQty.toNumber()).toBe(25);
  });

  it('Q18·US6-1 스캔 미사용 — 출고 시각 순, 쓴 양 = 출고 − 반납, 반납은 뒤 덩이에서 줄인다', () => {
    const [m] = issueMaterials([row(2n, 60, '02:00'), row(1n, 100, '01:00')], new Map([[2n, d(10)]]), convert);
    expect(portions(m)).toEqual([[1n, 100], [2n, 50]]);
    expect(m).toMatchObject({ source: 'ISSUE', inputQty: null });
    expect([m.issueQty, m.returnQty, m.usedQty].map((v) => v.toNumber())).toEqual([160, 10, 150]);
  });

  it('R-6 생산 수량 = 배분 양품 + 불량 몫, 배분 없는 실적은 마지막 생산 LOT · 생산 순서는 선발행 순번', () => {
    const at = (h: string) => new Date(`2026-11-27T${h}:00.000Z`);
    const lots = producedLots([
      { goodQty: d(90), otherQty: d(9), occurredAt: at('02:00'), allocations: [{ lotId: 22n, qty: d(30) }, { lotId: 21n, qty: d(60) }] },
      { goodQty: d(0), otherQty: d(4), occurredAt: at('03:00'), allocations: [] },
    ], [{ lotId: 21n, seq: 1 }, { lotId: 22n, seq: 2 }]);
    expect(lots.map((lot) => [lot.lotId, lot.producedQty.toNumber()])).toEqual([[21n, 66], [22n, 37]]);
    expect(producedLots([{ goodQty: d(5), otherQty: d(0), occurredAt: at('01:00'), allocations: [] }], [])).toEqual([]);
  });

  it('정정된 실적은 잎의 양을 원본 배분 비율로 나눈다', () => {
    const lots = producedLots([
      { goodQty: d(80), otherQty: d(0), occurredAt: new Date('2026-11-27T02:00:00Z'), allocations: [{ lotId: 21n, qty: d(50) }, { lotId: 22n, qty: d(50) }] },
    ], [{ lotId: 21n, seq: 1 }, { lotId: 22n, seq: 2 }]);
    expect(lots.map((lot) => lot.producedQty.toNumber())).toEqual([40, 40]);
  });
});
