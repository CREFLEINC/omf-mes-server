import { estimateBasis, linkBasisOf } from './flow-sql';

describe('estimateBasis', () => {
  it('이음이 없으면 null 이다 — 투입 없음·투입만·문서로만 이어진 LOT', () => {
    expect(estimateBasis(false, ['WORK_ORDER_ESTIMATE'])).toBeNull();
    expect(estimateBasis(false, [])).toBeNull();
  });

  it('이음이 있으면 덜 정확한 근거가 앞선다 — W/O 단위 → 투입 시각 계보 → 최종 마감 매칭(피처 017)', () => {
    expect(estimateBasis(true, ['LOT_GENEALOGY_ESTIMATE', 'WORK_ORDER_ESTIMATE'])).toBe('WORK_ORDER_ESTIMATE');
    expect(estimateBasis(true, ['FINAL_CLOSE_ESTIMATE', 'LOT_GENEALOGY_ESTIMATE'])).toBe('LOT_GENEALOGY_ESTIMATE');
    expect(estimateBasis(true, ['FINAL_CLOSE_ESTIMATE', null])).toBe('FINAL_CLOSE_ESTIMATE');
  });

  it('Q4·FR-005 W/O 이음 근거 — 최종 마감 전 null · 최종 마감 매칭 · 배포 전 마감은 계보 있으면 계보, 없으면 W/O 단위(SC-007)', () => {
    expect(linkBasisOf('OPEN', true)).toBeNull();
    expect(linkBasisOf('FINAL', false)).toBe('FINAL_CLOSE_ESTIMATE');
    expect(linkBasisOf('LEGACY', true)).toBe('LOT_GENEALOGY_ESTIMATE');
    expect(linkBasisOf('LEGACY', false)).toBe('WORK_ORDER_ESTIMATE');
  });
});
