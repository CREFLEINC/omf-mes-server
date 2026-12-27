import { Injectable, OnApplicationShutdown, OnModuleInit } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';

/**
 * 서버 연결에만 거는 제한(성능 #1395 1단계 A · 사용자 결정). 느린 질의 하나가 연결을 수십 초씩 쥐어
 * 풀 전체가 멈추던 것을 막는다. migrate·시드·psql·백업은 이 클래스를 거치지 않으므로 걸리지 않는다.
 * DATABASE_URL 에 이미 적힌 값은 그대로 둔다 — 운영자가 URL 로 바꿀 수 있게.
 */
const SESSION_LIMITS = [
  ['statement_timeout', '30s'],
  ['lock_timeout', '10s'],
] as const;
const CONNECTION_LIMIT = '20';
/**
 * 트랜잭션이 연결을 기다리는 시간. Prisma 기본은 2초라, 낱개 질의가 10초(`pool_timeout`)를 기다리는 동안 트랜잭션으로 시작하는
 * 요청(목록 조회·쓰기 대부분)만 먼저 500 이 됐다. 둘을 맞춘다. 자기 값을 적은 자리는 그 값을 쓴다.
 */
const TRANSACTION_MAX_WAIT_MS = 10_000;

export function withServerLimits(databaseUrl: string): string {
  const url = new URL(databaseUrl);
  const params = url.searchParams;
  if (!params.has('connection_limit')) params.set('connection_limit', CONNECTION_LIMIT);
  // Prisma 엔진은 `options` 를 PostgreSQL 시작 매개변수로 넘긴다 — 연결마다 SET 을 따로 보내지 않아도 된다(실측).
  const options = params.get('options') ?? '';
  const missing = SESSION_LIMITS.filter(([name]) => !new RegExp(`\\b${name}\\s*=`).test(options));
  if (missing.length > 0) {
    params.set('options', [options, ...missing.map(([name, value]) => `-c ${name}=${value}`)].filter(Boolean).join(' '));
  }
  return url.toString();
}

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnApplicationShutdown {
  constructor() {
    const databaseUrl = process.env.DATABASE_URL;
    super({
      transactionOptions: { maxWait: TRANSACTION_MAX_WAIT_MS },
      ...(databaseUrl ? { datasourceUrl: withServerLimits(databaseUrl) } : {}),
    });
  }

  async onModuleInit(): Promise<void> {
    await this.$connect();
  }

  /** 맨 마지막 단계에서 끊는다 — 먼저 끊으면 처리 중인 요청과 실행기의 잠금 놓기가 연결을 다시 열고, 그 연결은 아무도 닫지 않는다. */
  async onApplicationShutdown(): Promise<void> {
    await this.$disconnect();
  }
}
