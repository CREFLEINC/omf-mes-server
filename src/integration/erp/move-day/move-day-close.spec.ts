import { lastCutoff } from './move-day-close';

describe('lastCutoff — 하루를 닫은 마지막 때', () => {
  const HANOI = 'Asia/Ho_Chi_Minh';

  it('야간조가 06:00 에 끝나면 현지 05:59 에는 그저께까지, 06:00 부터 어제까지 닫혔다', () => {
    expect(lastCutoff(new Date('2026-12-21T22:59:00.000Z'), HANOI, '06:00:00'))
      .toEqual({ date: '2026-12-21', at: new Date('2026-12-20T23:00:00.000Z') });
    expect(lastCutoff(new Date('2026-12-21T23:00:00.000Z'), HANOI, '06:00:00'))
      .toEqual({ date: '2026-12-22', at: new Date('2026-12-21T23:00:00.000Z') });
  });

  it('야간조가 없으면 현지 자정에 닫는다', () => {
    expect(lastCutoff(new Date('2026-12-21T16:59:59.000Z'), HANOI, '00:00:00'))
      .toEqual({ date: '2026-12-21', at: new Date('2026-12-20T17:00:00.000Z') });
    expect(lastCutoff(new Date('2026-12-21T17:00:00.000Z'), HANOI, '00:00:00'))
      .toEqual({ date: '2026-12-22', at: new Date('2026-12-21T17:00:00.000Z') });
  });
});
