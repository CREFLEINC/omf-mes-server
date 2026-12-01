import { CandidateRow, MAX_CANDIDATES, orderCandidates } from './wip-candidates';

const row = (lotId: number, producedOn: string, seq: number | null = 1): CandidateRow => ({
  lotId: BigInt(lotId), lotNo: `L${lotId}`, producedOn, seq, workOrderId: 1n, workOrderNo: 'WO1', productionPlanNo: 'PP1',
  remainingQty: 10, uomId: 1n, uomCode: 'EA',
});
const ids = (rows: CandidateRow[]) => rows.map((r) => Number(r.lotId));

describe('반제품 후보 정렬·생산일 (피처 018 FR-009b · R-6)', () => {
  const rows = [row(1, '2026-11-30', 1), row(2, '2026-12-01', 2), row(3, '2026-12-01', 1), row(4, '2026-11-29', null)];

  it('Q26·US5-1 — 기본은 생산일 내림차순, 같은 날은 work_order_lot_seq·LOT id 도 같은 방향(방금 만든 LOT 이 위)', () => {
    expect(ids(orderCandidates(rows, {}).items)).toEqual([2, 3, 1, 4]);
  });

  it('Q26·US5-2 — sort=asc 는 방향만 뒤집는다(오래된 LOT 먼저)', () => {
    expect(ids(orderCandidates(rows, { sort: 'asc' }).items)).toEqual([4, 1, 3, 2]);
  });

  it('Q26·US5-2 — producedOn 하나면 그 날만 · US5-4 없는 날이면 빈 목록', () => {
    expect(ids(orderCandidates(rows, { producedOn: '2026-12-01' }).items)).toEqual([2, 3]);
    expect(orderCandidates(rows, { producedOn: '2026-10-01' }).items).toEqual([]);
  });

  it(`R-6 — 최대 ${MAX_CANDIDATES}줄, 넘으면 truncated`, () => {
    const many = Array.from({ length: MAX_CANDIDATES + 1 }, (_, index) => row(index + 1, '2026-12-01'));
    const result = orderCandidates(many, {});
    expect([result.items.length, result.truncated]).toEqual([MAX_CANDIDATES, true]);
    expect(orderCandidates(rows, {}).truncated).toBe(false);
  });
});
