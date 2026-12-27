import { monitorEventLoopDelay } from 'node:perf_hooks';

import { RouteStats, roundMs } from './route-stats';

const PROBE_MS = 5_000;
const FLUSH_MS = 60_000;

/**
 * DB 연결을 얻기까지 기다린 시간의 1분 요약(`db_wait`). 연결 20개가 모두 쓰이는 동안 요청은 줄을 서는데, 그 기다림은
 * 질의 통계에도 느린 질의 로그에도 남지 않는다. Prisma 의 연결 지표는 없어질 기능이라, 가장 가벼운 질의를 5초마다 보내
 * 돌아온 시간을 잰다 — 평소 몇 ms 이고, 커지면 연결이 모자란 것이다.
 * `loopMs` 가 함께 크면 연결이 아니라 서버의 계산이 밀린 것이다.
 */
export function startDbWaitLog(ping: () => Promise<unknown>, env: NodeJS.ProcessEnv = process.env): () => void {
  if (env.REQUEST_LOG === 'off') return () => undefined;
  const stats = new RouteStats();
  const loop = monitorEventLoopDelay({ resolution: 20 });
  loop.enable();
  let waiting = false;

  const probe = async (): Promise<void> => {
    // 앞의 것이 아직 줄에 서 있으면 더 세우지 않는다 — 모자란 연결을 재느라 더 쓰게 된다.
    if (waiting) return;
    waiting = true;
    const start = performance.now();
    const failed = await ping().then(() => false, () => true);
    stats.record('DB', 'wait', failed ? 500 : 200, performance.now() - start);
    waiting = false;
  };
  const flush = (): void => {
    const [minute] = stats.drain();
    const { count = 0, errors = 0, p50 = null, p95 = null, max = null } = minute ?? {};
    process.stdout.write(`${JSON.stringify({ type: 'db_wait', at: new Date().toISOString(), count, errors, p50, p95, max, waiting, loopMs: roundMs(loop.max / 1e6) })}\n`);
    loop.reset();
  };

  const timers = [setInterval(() => void probe(), PROBE_MS).unref(), setInterval(flush, FLUSH_MS).unref()];
  return () => {
    timers.forEach(clearInterval);
    loop.disable();
  };
}
