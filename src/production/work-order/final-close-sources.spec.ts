import { Prisma } from '@prisma/client';

import { matchFinalClose } from '../../core/lot';
import { Convert, SourceRow, issueFillMaterials, inputMaterials, issueMaterials, producedLots } from './final-close-sources';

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

  it('018 FR-006 — 관리자 반제품 투입 확인(rank 1)은 현장 투입 뒤 → 그 안에서 occurred_at → id 순서다(등록 시각이 앞서도)', () => {
    const admin = { ...row(3n, 15, '00:30'), rank: 1 };
    const [m] = inputMaterials([row(2n, 20, '04:00'), admin, row(1n, 60, '03:00')], [], new Map(), convert);
    expect(portions(m)).toEqual([[1n, 60], [2n, 20], [3n, 15]]);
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

  it('FR-019·US6-9 자재 덩이 = 출고 순서 + 채움 등록 순서, LOT 마다 반영 반납 + 폐기를 그 LOT 출고 덩이 뒤부터 덜어 낸다', () => {
    // A-LOT1 두 번 출고(60·60) · A-LOT2 100(반영 반납 15 + 폐기 5 = 20 덜기) · 채움 B-LOT 4 — A-LOT1 덜기 30 은 늦은 줄부터.
    const [m] = issueFillMaterials(
      [row(1n, 60, '00:10'), row(2n, 100, '00:20'), row(1n, 60, '00:30')], [row(3n, 4, '05:00')],
      new Map([[2n, d(20)], [1n, d(30)]]), convert,
    );
    expect(portions(m)).toEqual([[1n, 60], [2n, 80], [1n, 30], [3n, 4]]);
    expect([m.issueQty, m.returnQty, m.usedQty].map((v) => v.toNumber())).toEqual([220, 50, 174]);
    expect(m).toMatchObject({ source: 'ISSUE', inputQty: null });
  });

  it('FR-019 채움만 있는 품목도 덩이가 된다(출고 0)', () => {
    const fill: SourceRow = { ...row(5n, 6, '05:00'), itemId: 9n };
    const groups = issueFillMaterials([], [fill], new Map(), convert);
    expect(groups.map((g) => [g.itemId, portions(g)])).toEqual([[9n, [[5n, 6]]]]);
  });

  it('S6 숫자 — A-LOT1 120·A-LOT2 80 출고, 스캔 순서와 상관없이 출고 순서로 F30-1(실적 80) ← A-LOT1 120·A-LOT2 40, F30-2(실적 20) ← A-LOT2 40', () => {
    const [m] = issueFillMaterials([row(1n, 120, '00:10'), row(2n, 80, '00:20')], [], new Map(), convert);
    const matches = matchFinalClose([{ itemId: ITEM, uomId: EA, methodCode: 'FINAL_CLOSE_ISSUE_ORDER', portions: m.portions }],
      [{ lotId: 31n, producedQty: d(80) }, { lotId: 32n, producedQty: d(20) }]);
    expect(matches.map((x) => [x.productLotId, x.materialLotId, x.materialQty.toNumber()])).toEqual([[31n, 1n, 120], [31n, 2n, 40], [32n, 2n, 40]]);
  });
});
