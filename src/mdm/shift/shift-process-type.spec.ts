import { shiftTimesOverlap, shiftsForProcessTypes } from './shift-process-type';

const shift = (startTime: string, endTime: string) => ({ startTime, endTime });

describe('shiftTimesOverlap — 하루 중 같은 시각을 덮는가', () => {
  it('맞닿기만 하면 겹치지 않는다 — 주간 끝과 야간 시작이 같은 20:00', () => {
    expect(shiftTimesOverlap(shift('08:00:00', '20:00:00'), shift('20:00:00', '08:00:00'))).toBe(false);
  });

  it('자정을 넘는 교대는 새벽 쪽도 본다', () => {
    expect(shiftTimesOverlap(shift('19:30:00', '07:30:00'), shift('06:00:00', '07:00:00'))).toBe(true);
    expect(shiftTimesOverlap(shift('19:30:00', '07:30:00'), shift('07:30:00', '19:30:00'))).toBe(false);
  });

  it('자정을 넘는 교대 둘은 늘 자정에서 겹친다', () => {
    expect(shiftTimesOverlap(shift('22:00:00', '02:00:00'), shift('23:00:00', '01:00:00'))).toBe(true);
  });

  it('한쪽이 다른 쪽 안에 들거나 몇 초만 걸쳐도 겹친다', () => {
    expect(shiftTimesOverlap(shift('08:00:00', '20:00:00'), shift('12:00:00', '13:00:00'))).toBe(true);
    expect(shiftTimesOverlap(shift('08:00:00', '20:00:00'), shift('19:59:59', '23:00:00'))).toBe(true);
  });
});

describe('shiftsForProcessTypes — 이미 읽은 한 공장의 교대에서 고른다', () => {
  const rows = [
    { id: 'C-D', process_type_code: null },
    { id: 'M-D', process_type_code: 'MACHINING' },
    { id: 'C-N', process_type_code: null },
    { id: 'A-D', process_type_code: 'ASSEMBLY' },
  ];
  const ids = (types: string[]) => shiftsForProcessTypes(rows, types).map((row) => row.id);

  it('그 유형 교대가 있으면 그것만, 없으면 공통 교대만', () => {
    expect(ids(['MACHINING'])).toEqual(['M-D']);
    expect(ids(['INSPECTION'])).toEqual(['C-D', 'C-N']);
  });

  it('유형 여럿은 유형마다 고른 것을 합치고 차례는 그대로 둔다', () => {
    expect(ids(['ASSEMBLY', 'MACHINING'])).toEqual(['M-D', 'A-D']);
    expect(ids(['ASSEMBLY', 'INSPECTION'])).toEqual(['C-D', 'C-N', 'A-D']);
  });

  it('유형이 없으면(공정을 모르면) 공장 교대 전부', () => {
    expect(ids([])).toEqual(['C-D', 'M-D', 'C-N', 'A-D']);
  });
});
