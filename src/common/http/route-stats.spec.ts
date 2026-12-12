import { RouteStats, SAMPLE_CAP } from './route-stats';

describe('RouteStats', () => {
  it('p50·p95·max 를 경로별로 낸다', () => {
    const stats = new RouteStats();
    for (let ms = 1; ms <= 100; ms += 1) stats.record('GET', '/api/a', 200, ms);
    stats.record('POST', '/api/a', 201, 7);

    expect(stats.drain()).toEqual([
      { method: 'GET', route: '/api/a', count: 100, errors: 0, p50: 50, p95: 95, max: 100 },
      { method: 'POST', route: '/api/a', count: 1, errors: 0, p50: 7, p95: 7, max: 7 },
    ]);
  });

  it('5xx 와 끊긴 요청(499)만 errors 로 센다', () => {
    const stats = new RouteStats();
    for (const status of [200, 401, 404, 409, 499, 500, 503]) stats.record('GET', '/api/a', status, 1);

    expect(stats.drain()[0]).toMatchObject({ count: 7, errors: 3 });
  });

  it('내보낸 뒤 비운다 — 요청 없는 분에는 줄이 없다', () => {
    const stats = new RouteStats();
    stats.record('GET', '/api/a', 200, 1);
    stats.drain();

    expect(stats.drain()).toEqual([]);
  });

  it('표본은 상한까지만 쥐고, 개수와 최대는 정확하다', () => {
    const stats = new RouteStats(() => 0.999999);
    const total = SAMPLE_CAP * 3;
    for (let i = 0; i < total; i += 1) stats.record('GET', '/api/a', 200, i === 5 ? 9999 : 1);
    const internal = (stats as unknown as { buckets: Map<string, { samples: number[] }> }).buckets;

    expect(internal.get('GET /api/a')?.samples).toHaveLength(SAMPLE_CAP);
    expect(stats.drain()[0]).toMatchObject({ count: total, max: 9999 });
  });
});
