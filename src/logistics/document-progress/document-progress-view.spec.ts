import { documentProgressView } from './document-progress-view';

const row = (plannedQty: number, processedQty: number) => ({
  documentId: 1n, documentNo: 'D-1', documentDate: new Date('2026-12-01T00:00:00Z'), documentSubTypeCode: null, statusCode: 'POSTED', plannedQty, processedQty, lines: [],
});
const eligibility = { successorCount: 0, cancellable: false } as Parameters<typeof documentProgressView>[2];

describe('문서 진행 남은 수량', () => {
  it('R-13 · T045 출고 요청은 LOT 통째로 더 나가도(요청 150 · 출고 200) 남은 수량 0', () => {
    expect(documentProgressView('MATERIAL_ISSUE_REQUEST', row(150, 200), eligibility).remainingQty).toBe(0);
    expect(documentProgressView('MATERIAL_ISSUE_REQUEST', row(150, 100), eligibility).remainingQty).toBe(50);
  });

  it('T045 다른 문서 유형은 지금 그대로(음수를 접지 않는다)', () => {
    expect(documentProgressView('GOODS_RECEIPT', row(100, 120), eligibility).remainingQty).toBe(-20);
  });
});
