import type { INestApplication } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { performance } from 'node:perf_hooks';

import { currentSession } from '../../auth/session-resolver.service';
import { currentTerminal } from '../../auth/terminal-context';
import { RouteStats, roundMs } from './route-stats';

const FLUSH_MS = 60_000;
const DEFAULT_SLOW_MS = 1000;
/** 라우터에 닿지 못한 요청(본문 해석 오류·CORS 사전 요청·없는 경로) — 주소를 그대로 쓰면 키가 끝없이 는다. */
const NO_ROUTE = '(no route)';
/** 응답을 다 받기 전에 끊긴 요청. nginx 의 관례 번호를 빌린다. */
const CLIENT_CLOSED = 499;

/**
 * 요청 시간 기록(성능 계획 #1395 0-2). 요청마다 한 줄을 쓰면 단말 90대에 하루 150만 줄이라
 * 컨테이너 로그 한도(100MB)를 반나절에 채우고 오류 로그까지 밀어낸다. 그래서 경로별 1분 요약
 * (`http_minute`)과, 느린 요청·5xx 만 한 줄씩(`http_slow`) 남긴다.
 *
 * ⛔ 요청 길에서는 시각 두 번·메모리 기록 하나만 한다 — DB·기다림·로그 쓰기를 넣지 않는다.
 */
export function configureRequestTiming(app: INestApplication, prefix: string, env: NodeJS.ProcessEnv = process.env): void {
  if (env.REQUEST_LOG === 'off') return;
  const slowMs = slowThreshold(env.REQUEST_LOG_SLOW_MS);
  const health = `/${prefix}/health`;
  const stats = new RouteStats();
  const write = (line: object): void => {
    process.stdout.write(`${JSON.stringify(line)}\n`);
  };
  const flush = (): void => {
    const at = new Date().toISOString();
    for (const minute of stats.drain()) write({ type: 'http_minute', at, ...minute });
  };

  setInterval(flush, FLUSH_MS).unref();
  // 서버를 닫을 때(배포 전환) 남은 몇십 초도 내보낸다.
  app.getHttpServer().on('close', flush);

  app.use((request: Request, response: Response, next: NextFunction) => {
    const start = performance.now();
    // `finish` 가 아니라 `close` — 단말이 기다리다 끊은 요청도 센다(그게 가장 느린 요청이다).
    response.once('close', () => {
      const route = routeOf(request);
      if (route === health) return;
      const ms = performance.now() - start;
      const status = response.writableFinished ? response.statusCode : CLIENT_CLOSED;
      stats.record(request.method, route, status, ms);
      if (ms >= slowMs || status >= 500 || status === CLIENT_CLOSED) {
        write({ type: 'http_slow', at: new Date().toISOString(), method: request.method, route, status, ms: roundMs(ms), who: whoOf(request) });
      }
    });
    next();
  });
}

function slowThreshold(value: string | undefined): number {
  const parsed = Number(value);
  return value !== undefined && value !== '' && Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_SLOW_MS;
}

/** 경로 «틀»(`/:id`) — 번호마다 줄이 갈리지 않고, 주소에 실린 값이 로그에 남지 않는다. */
function routeOf(request: Request): string {
  const path = (request.route as { path?: unknown } | undefined)?.path;
  return typeof path === 'string' ? `${request.baseUrl}${path}` : NO_ROUTE;
}

function whoOf(request: Request): string | null {
  const session = currentSession(request);
  if (session) return `user:${session.userId}`;
  const terminal = currentTerminal(request);
  return terminal ? `terminal:${terminal.terminalId}` : null;
}
