import { ContractException } from '../../common/errors';
import { ShiftBreak, assertBreaks, sortBreaks } from './shift-break';

const NIGHT = { startTime: '20:00:00', endTime: '08:00:00' };
const DAY = { startTime: '08:00:00', endTime: '20:00:00' };

const rest = (startTime: string, endTime: string, breakName = '휴식'): ShiftBreak => ({ breakName, startTime, endTime });

function errorsOf(shift: typeof DAY, breaks: ShiftBreak[]): { field: string; code: string }[] {
  try {
    assertBreaks(shift, breaks);
    return [];
  } catch (error) {
    if (!(error instanceof ContractException)) throw error;
    return error.errors.map((item) => ({ field: (item as { field: string }).field, code: item.code }));
  }
}

/** 교대 휴식(사용자 2026-12-02) — 자동 분배의 교대별 최대 수량이 이 시간을 뺀다. */
describe('교대 휴식 검사', () => {
  it('자정을 넘는 교대는 교대 시작 기준으로 본다 — 야간의 23:30~00:30 은 안, 07:30~08:30 · 19:00~20:30 은 밖', () => {
    expect(errorsOf(NIGHT, [rest('23:30:00', '00:30:00'), rest('07:00:00', '08:00:00')])).toEqual([]);
    expect(errorsOf(NIGHT, [rest('07:30:00', '08:30:00'), rest('19:00:00', '20:30:00')])).toEqual([
      { field: 'breaks[0].startTime', code: 'RANGE' },
      { field: 'breaks[1].startTime', code: 'RANGE' },
    ]);
    /* 주간 교대에서는 자정을 넘는 휴식이 교대 밖이다. */
    expect(errorsOf(DAY, [rest('19:30:00', '08:30:00')])).toEqual([{ field: 'breaks[0].startTime', code: 'RANGE' }]);
  });

  it('휴식끼리 겹치면 400 — 맞닿는 것은 되고, 앞 휴식이 통째로 덮은 뒤 휴식들도 잡는다', () => {
    expect(errorsOf(DAY, [rest('12:00:00', '13:00:00'), rest('13:00:00', '13:10:00')])).toEqual([]);
    expect(errorsOf(DAY, [rest('15:00:00', '15:10:00'), rest('12:00:00', '16:00:00'), rest('13:00:00', '13:10:00')])).toEqual([
      { field: 'breaks[2].startTime', code: 'INVALID' },
      { field: 'breaks[0].startTime', code: 'INVALID' },
    ]);
  });

  it('시작과 끝이 같거나 이름이 공백이면 400 이다', () => {
    expect(errorsOf(DAY, [rest('12:00:00', '12:00:00', '  ')])).toEqual([
      { field: 'breaks[0].breakName', code: 'REQUIRED' },
      { field: 'breaks[0].endTime', code: 'INVALID' },
    ]);
  });

  it('교대 시작에 가까운 휴식부터 늘어선다 — 야간은 23:00 이 02:00 보다 앞이다', () => {
    expect(sortBreaks(NIGHT, [rest('02:00:00', '02:30:00'), rest('23:00:00', '23:30:00')]).map((item) => item.startTime)).toEqual([
      '23:00:00',
      '02:00:00',
    ]);
  });
});
