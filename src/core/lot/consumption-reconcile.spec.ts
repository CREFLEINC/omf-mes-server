import { Prisma } from '@prisma/client';

import { ReconcileLot, expectedByItem, reconcileBlockers, reconcileRows } from './consumption-reconcile';

const d = (value: number) => new Prisma.Decimal(value);
const A = 1n;
const B = 2n;
const C = 3n;
function lot(itemId: bigint, lotNo: string, over: Partial<Record<'issued' | 'returned' | 'scrapped' | 'filled', number>> & { unconfirmed?: boolean } = {}): ReconcileLot {
  const issued = d(over.issued ?? 0);
  const returned = d(over.returned ?? 0);
  const scrapped = d(over.scrapped ?? 0);
  const remaining = Prisma.Decimal.max(0, issued.minus(returned).minus(scrapped));
  return { lotNo, itemId, issued, returned, scrapped, filled: d(over.filled ?? 0), remaining, unconfirmed: over.unconfirmed === true };
}
const nums = (row: object) =>
  Object.fromEntries(Object.entries(row).map(([key, value]) => [key, value instanceof Prisma.Decimal ? value.toNumber() : value]));

describe('소모 대조 — W/O 자재 넘김 (사용자 결정 2026-12-10)', () => {
  it('넘김 합을 품목 줄에 싣고 실제는 남은 양으로 센다 — 출고 220 · 보냄 20 → 실제 200 MATCH, 출고 180 · 받음 20 → 실제 200 MATCH', () => {
    const sent: ReconcileLot = { ...lot(A, 'A-LOT1', { issued: 220 }), remaining: d(200), transferredOut: d(20) };
    const got: ReconcileLot[] = [lot(B, 'B-LOT1', { issued: 180 }), { ...lot(B, 'A-LOT1'), remaining: d(20), transferredIn: d(20) }];
    const rows = reconcileRows(new Map([[A, d(200)], [B, d(200)]]), [sent, ...got]).map(nums);
    expect(rows).toEqual([
      expect.objectContaining({ itemId: A, issuedQty: 220, transferredInQty: 0, transferredOutQty: 20, actualQty: 200, diffQty: 0, judgement: 'MATCH' }),
      expect.objectContaining({ itemId: B, issuedQty: 180, transferredInQty: 20, transferredOutQty: 0, actualQty: 200, diffQty: 0, judgement: 'MATCH' }),
    ]);
  });
});

describe('소모 대조 (피처 020 T026)', () => {
  it('US1-1 기대 = 실제 → MATCH, 막힘 없음', () => {
    const lots = [lot(A, 'A-LOT1', { issued: 120 }), lot(A, 'A-LOT2', { issued: 80 }), lot(B, 'B-LOT1', { issued: 100 })];
    const rows = reconcileRows(new Map([[A, d(200)], [B, d(100)]]), lots);
    expect(rows.map((row) => row.judgement)).toEqual(['MATCH', 'MATCH']);
    expect(reconcileBlockers(rows, lots)).toEqual([]);
  });

  it('US1-2 A 출고 220 · 기대 200 → 남음 20 · US1-3 B 모자람 10', () => {
    const lots = [lot(A, 'A-LOT1', { issued: 120 }), lot(A, 'A-LOT2', { issued: 100 }), lot(B, 'B-LOT1', { issued: 90 })];
    const rows = reconcileRows(new Map([[A, d(200)], [B, d(100)]]), lots).map(nums);
    expect(rows).toEqual([
      { itemId: A, expectedQty: 200, issuedQty: 220, returnedQty: 0, scrappedQty: 0, purgedQty: 0, filledQty: 0, transferredInQty: 0, transferredOutQty: 0, actualQty: 220, diffQty: 20, judgement: 'SURPLUS', toleranceQty: 0 },
      { itemId: B, expectedQty: 100, issuedQty: 90, returnedQty: 0, scrappedQty: 0, purgedQty: 0, filledQty: 0, transferredInQty: 0, transferredOutQty: 0, actualQty: 90, diffQty: -10, judgement: 'SHORTAGE', toleranceQty: 0 },
    ]);
  });

  it('US1-4 BOM 에 없는 품목 출고 = 기대 0 · 남음 · 출고 없는 BOM 품목은 실제 0 모자람', () => {
    const rows = reconcileRows(new Map([[A, d(50)]]), [lot(C, 'C-LOT1', { issued: 7, returned: 2 })]).map(nums);
    expect(rows.map((row) => [row.itemId, row.expectedQty, row.actualQty, row.judgement])).toEqual([[A, 50, 0, 'SHORTAGE'], [C, 0, 5, 'SURPLUS']]);
  });

  it('반영 반납·폐기·채움이 실제에 든다 — Q6 A 220 − 반납 15 − 폐기 5 = 200, Q7 B 90 + 채움 6 + 4 = 100', () => {
    const lots = [
      lot(A, 'A-LOT1', { issued: 120 }), lot(A, 'A-LOT2', { issued: 100, returned: 15, scrapped: 5 }),
      lot(B, 'B-LOT1', { issued: 90 }), lot(B, 'B-LOT5', { filled: 6 }), lot(B, 'B-LOT9', { filled: 4 }),
    ];
    const rows = reconcileRows(new Map([[A, d(200)], [B, d(100)]]), lots).map(nums);
    expect(rows.map((row) => [row.returnedQty, row.scrappedQty, row.filledQty, row.actualQty, row.judgement]))
      .toEqual([[15, 5, 0, 200, 'MATCH'], [0, 0, 10, 100, 'MATCH']]);
  });

  it('Q17 환산 불가 품목은 UOM_UNCONVERTIBLE 로 막는다(차이 null)', () => {
    const rows = reconcileRows(new Map([[A, null]]), [lot(A, 'A-LOT1', { issued: 10 })]);
    expect([rows[0].judgement, rows[0].diffQty]).toEqual(['UOM_UNCONVERTIBLE', null]);
    expect(reconcileBlockers(rows, [])).toEqual([{ code: 'CONSUMPTION_MISMATCH', items: [{ itemId: A, diffQty: null, judgement: 'UOM_UNCONVERTIBLE' }] }]);
  });

  it('BOM 에 같은 품목 두 줄 — 줄마다 올림 뒤 품목으로 합친다, 한 줄이라도 환산 불가면 그 품목 null', () => {
    expect(expectedByItem([{ itemId: A, stockQty: d(0.34) }, { itemId: A, stockQty: d(0.67) }, { itemId: B, stockQty: d(3) }]))
      .toEqual(new Map([[A, d(1.01)], [B, d(3)]]));
    expect(expectedByItem([{ itemId: A, stockQty: d(1) }, { itemId: A, stockQty: null }]).get(A)).toBeNull();
  });

  it('US6-5·I-10 투입 확인 안 된 LOT 과 불일치를 함께 싣는다(두 사유)', () => {
    const lots = [lot(A, 'A-LOT1', { issued: 120 }), lot(A, 'A-LOT2', { issued: 100, unconfirmed: true })];
    const rows = reconcileRows(new Map([[A, d(200)]]), lots);
    expect(reconcileBlockers(rows, lots).map((blocker) => blocker.code)).toEqual(['CONSUMPTION_MISMATCH', 'INPUT_UNCONFIRMED']);
    expect(reconcileBlockers(rows, lots)[1]).toEqual({ code: 'INPUT_UNCONFIRMED', lotNos: ['A-LOT2'] });
  });
});

describe('소모 대조 — 자재 반납 허용 % (사용자 결정 2026-12-10)', () => {
  const pct = (value: number) => d(value);

  it('모자람이 허용량(기대 × %) 안이면 막지 않는다 — 판정은 SHORTAGE 그대로(채움은 SHORTAGE 일 때만 받는다)', () => {
    const rows = reconcileRows(new Map([[A, d(200)]]), [lot(A, 'A-LOT1', { issued: 220, returned: 30 })], pct(5));
    expect([rows[0].judgement, rows[0].diffQty?.toNumber(), rows[0].toleranceQty.toNumber()]).toEqual(['SHORTAGE', -10, 10]);
    expect(reconcileBlockers(rows, [])).toEqual([]);
  });

  it('허용량을 넘는 모자람은 막는다', () => {
    const rows = reconcileRows(new Map([[A, d(200)]]), [lot(A, 'A-LOT1', { issued: 220, returned: 31 })], pct(5));
    expect(reconcileBlockers(rows, []).map((blocker) => blocker.code)).toEqual(['CONSUMPTION_MISMATCH']);
  });

  it('남음(SURPLUS)은 허용량과 상관없이 막는다 — 허용 % 는 덜 쓴 쪽만 받는다', () => {
    const rows = reconcileRows(new Map([[A, d(200)]]), [lot(A, 'A-LOT1', { issued: 205 })], pct(5));
    expect([rows[0].judgement, reconcileBlockers(rows, []).length]).toEqual(['SURPLUS', 1]);
  });

  it('허용 % 를 넘기지 않으면 허용량 0 이다', () => {
    const rows = reconcileRows(new Map([[A, d(200)]]), [lot(A, 'A-LOT1', { issued: 199 })]);
    expect([rows[0].toleranceQty.toNumber(), reconcileBlockers(rows, []).length]).toEqual([0, 1]);
  });
});
