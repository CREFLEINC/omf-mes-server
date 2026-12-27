import { SharedResult } from './dashboard-shared-result';

describe('대시보드 결과 함께 쓰기', () => {
  let count: number;
  const compute = () => Promise.resolve(++count);

  beforeEach(() => {
    count = 0;
    jest.useFakeTimers();
  });
  afterEach(() => jest.useRealTimers());

  it('30초 안에는 한 번만 계산하고, 지나면 다시 계산한다', async () => {
    const shared = new SharedResult<number>(30);
    expect(await shared.get('a', compute)).toBe(1);
    jest.advanceTimersByTime(29_999);
    expect(await shared.get('a', compute)).toBe(1);
    jest.advanceTimersByTime(1);
    expect(await shared.get('a', compute)).toBe(2);
  });

  it('계산이 끝나기 전에 함께 온 요청은 같은 계산을 기다린다', async () => {
    const shared = new SharedResult<number>(30);
    expect(await Promise.all([shared.get('a', compute), shared.get('a', compute)])).toEqual([1, 1]);
  });

  it('물음이 다르면 따로 계산한다', async () => {
    const shared = new SharedResult<number>(30);
    expect([await shared.get('a', compute), await shared.get('b', compute)]).toEqual([1, 2]);
  });

  it('실패는 함께 쓰지 않는다 — 다음 요청이 다시 계산한다', async () => {
    const shared = new SharedResult<number>(30);
    await expect(shared.get('a', () => Promise.reject(new Error('DB')))).rejects.toThrow('DB');
    expect(await shared.get('a', compute)).toBe(1);
  });
});
