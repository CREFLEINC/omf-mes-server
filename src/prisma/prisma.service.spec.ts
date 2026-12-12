import { withServerLimits } from './prisma.service';

const BASE = 'postgresql://omf:p%40ss@db:5432/omf_mes?schema=public';

function paramsOf(url: string): URLSearchParams {
  return new URL(url).searchParams;
}

describe('withServerLimits — 서버 연결에 거는 제한', () => {
  it('URL 에 없으면 질의 30초·잠금 10초·연결 20 을 붙이고 나머지는 그대로 둔다', () => {
    const url = withServerLimits(BASE);

    expect(paramsOf(url).get('options')).toBe('-c statement_timeout=30s -c lock_timeout=10s');
    expect(paramsOf(url).get('connection_limit')).toBe('20');
    expect(paramsOf(url).get('schema')).toBe('public');
    expect(new URL(url).password).toBe('p%40ss');
    expect(new URL(url).pathname).toBe('/omf_mes');
  });

  it('URL 에 적힌 값은 존중한다 — 빠진 것만 더한다', () => {
    const url = withServerLimits(`${BASE}&connection_limit=10&options=${encodeURIComponent('-c statement_timeout=5min -c search_path=app')}`);

    expect(paramsOf(url).get('connection_limit')).toBe('10');
    expect(paramsOf(url).get('options')).toBe('-c statement_timeout=5min -c search_path=app -c lock_timeout=10s');
  });

  it('`--이름=값` 꼴로 적어도 이미 있는 것으로 본다', () => {
    const url = withServerLimits(`${BASE}&options=${encodeURIComponent('--lock_timeout=2s --statement_timeout=0')}`);

    expect(paramsOf(url).get('options')).toBe('--lock_timeout=2s --statement_timeout=0');
  });
});
