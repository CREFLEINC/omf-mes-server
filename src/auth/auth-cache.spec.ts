import { TokenCache } from './auth-cache';

/** 서명 없이 `exp` 만 읽히는 JWT 모양 글자 — 기억은 서명을 다시 보지 않는다(담을 때 이미 검증을 지났다). */
const tokenOf = (id: string, expSeconds?: number): string =>
  `h.${Buffer.from(JSON.stringify({ id, ...(expSeconds === undefined ? {} : { exp: expSeconds }) })).toString('base64url')}.s`;

describe('TokenCache', () => {
  let now: number;
  beforeEach(() => {
    now = Date.UTC(2026, 11, 13);
    jest.spyOn(Date, 'now').mockImplementation(() => now);
  });
  afterEach(() => jest.restoreAllMocks());

  const cache = () => new TokenCache<{ owner: string }>((value) => value.owner);

  it('같은 토큰은 30초 안에 다시 읽지 않고, 30초가 지나면 다시 읽는다', async () => {
    const tokens = cache();
    const load = jest.fn().mockResolvedValue({ owner: '1' });

    await tokens.resolve(tokenOf('a'), load);
    now += 29_999;
    await tokens.resolve(tokenOf('a'), load);
    expect(load).toHaveBeenCalledTimes(1);

    now += 1;
    await tokens.resolve(tokenOf('a'), load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('토큰 만료 시각을 넘겨 기억하지 않는다', async () => {
    const tokens = cache();
    const load = jest.fn().mockResolvedValue({ owner: '1' });
    const token = tokenOf('a', now / 1000 + 5);

    await tokens.resolve(token, load);
    now += 5_000;
    await tokens.resolve(token, load);

    expect(load).toHaveBeenCalledTimes(2);
  });

  it('거절(null · 예외)은 담지 않는다 — 고친 뒤 바로 통해야 한다', async () => {
    const tokens = cache();
    const load = jest.fn().mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('db')).mockResolvedValue({ owner: '1' });

    await expect(tokens.resolve(tokenOf('a'), load)).resolves.toBeNull();
    await expect(tokens.resolve(tokenOf('a'), load)).rejects.toThrow('db');
    await expect(tokens.resolve(tokenOf('a'), load)).resolves.toEqual({ owner: '1' });
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('주인을 지우면 그 주인의 토큰만 다시 읽는다', async () => {
    const tokens = cache();
    const loadA = jest.fn().mockResolvedValue({ owner: '1' });
    const loadB = jest.fn().mockResolvedValue({ owner: '2' });
    await tokens.resolve(tokenOf('a'), loadA);
    await tokens.resolve(tokenOf('b'), loadB);

    tokens.forgetOwner('1');
    await tokens.resolve(tokenOf('a'), loadA);
    await tokens.resolve(tokenOf('b'), loadB);

    expect(loadA).toHaveBeenCalledTimes(2);
    expect(loadB).toHaveBeenCalledTimes(1);
  });

  it('⛔ 읽는 사이 지우기가 끼면 그 읽기 결과를 담지 않는다 — 지우기 전 값을 30초 더 쓰게 된다', async () => {
    const tokens = cache();
    let finish: (value: { owner: string }) => void = () => undefined;
    const slow = jest.fn().mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const pending = tokens.resolve(tokenOf('a'), slow);

    tokens.forgetOwner('1');
    finish({ owner: '1' });
    await pending;
    slow.mockResolvedValue({ owner: '1' });
    await tokens.resolve(tokenOf('a'), slow);

    expect(slow).toHaveBeenCalledTimes(2);
  });

  it('1만 개를 넘겨 담지 않는다 — 오래 담긴 것부터 버린다', async () => {
    const tokens = cache();
    const load = jest.fn().mockResolvedValue({ owner: '1' });
    for (let i = 0; i <= 10_000; i += 1) await tokens.resolve(tokenOf(String(i)), load);

    expect(tokens.size).toBe(10_000);
    await tokens.resolve(tokenOf('10000'), load);
    await tokens.resolve(tokenOf('0'), load);
    expect(load).toHaveBeenCalledTimes(10_002);
  });
});
