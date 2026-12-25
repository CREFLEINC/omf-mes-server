import { buildInspectionResultWhere } from './inspection-result-query.service';

/** 취소된 수동 검사는 늘 빠지고(사용자 결정 2026-12-15), 취소한 판정은 상태로 찾지 않으면 빠진다(사용자 결정 2026-12-25). */
const NOT_CANCELLED = { status_code: { not: 'CANCELLED' }, NOT: { inspection_request: { target_type_code: 'MANUAL', status_code: 'CANCELLED' } } };

/** omf-all-around#85 · 장부 P-76 — 검사 결과 목록을 LOT 하나로 좁힌다. */
describe('buildInspectionResultWhere — lotId', () => {
  it('lotId 는 결과의 검사 의뢰 LOT 으로 건다 — 수동 등록 건은 수동 표의 LOT 으로(사용자 결정 2026-12-15)', () => {
    expect(buildInspectionResultWhere({ lotId: 7, inspectionTypeCode: 'IQC' })).toEqual({
      ...NOT_CANCELLED,
      inspection_request: {
        inspection_type_code: 'IQC',
        AND: [{ OR: [{ lot_id: 7 }, { inspection_request_manual: { lot_id: 7 } }] }],
      },
    });
  });

  it('lotId 가 없으면 LOT 조건을 싣지 않는다', () => {
    expect(buildInspectionResultWhere({ itemId: 3 })).toEqual({ ...NOT_CANCELLED, inspection_request: { item_id: 3 } });
  });

  it('취소한 판정은 그 상태로 찾을 때만 나온다', () => {
    expect(buildInspectionResultWhere({ statusCode: 'CANCELLED' }).status_code).toBe('CANCELLED');
  });
});
