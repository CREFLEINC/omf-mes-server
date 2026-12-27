/**
 * 서버 연결의 시간 제한·연결 수(성능 #1395 1단계 A). 앱이 실제로 쓰는 연결에서 잰다 —
 * URL 에 적은 값이 엔진을 거쳐 PostgreSQL 세션까지 가는지는 문서가 아니라 SHOW 로만 알 수 있다.
 */
import { INestApplication } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { Test } from '@nestjs/testing';

import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';

type Setting = { value: string }[];

/** DATABASE_URL 을 잠깐 바꿔 서버와 같은 방법으로 연결을 만든다. */
function serviceWith(edit: (url: URL) => void): PrismaService {
  const original = process.env.DATABASE_URL as string;
  const url = new URL(original);
  edit(url);
  process.env.DATABASE_URL = url.toString();
  try {
    return new PrismaService();
  } finally {
    process.env.DATABASE_URL = original;
  }
}

describe('서버 DB 연결 제한 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    prisma = app.get(PrismaService);
  });

  afterAll(async () => {
    await app.close();
  });

  it('앱 연결에 질의 30초·잠금 10초가 걸리고 트랜잭션 안에서도 같다', async () => {
    const show = async (db: Prisma.TransactionClient) => ({
      statement: (await db.$queryRaw<Setting>`SELECT current_setting('statement_timeout') AS value`)[0].value,
      lock: (await db.$queryRaw<Setting>`SELECT current_setting('lock_timeout') AS value`)[0].value,
    });

    expect(await show(prisma)).toEqual({ statement: '30s', lock: '10s' });
    expect(await prisma.$transaction((tx) => show(tx))).toEqual({ statement: '30s', lock: '10s' });
  });

  it('잠금을 10초 넘게 기다리지 않고 끊는다', async () => {
    const holder = new PrismaClient();
    const [{ plant_id: plantId }] = await prisma.$queryRaw<{ plant_id: bigint }[]>`SELECT plant_id FROM mdm.plant ORDER BY plant_id LIMIT 1`;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => (locked = resolve));
    const holding = holder.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM mdm.plant WHERE plant_id = ${plantId} FOR UPDATE`;
        locked();
        await held;
      },
      { timeout: 25_000 },
    );
    try {
      await lockTaken;
      const started = Date.now();
      const waiting = prisma.$queryRaw`SELECT 1 FROM mdm.plant WHERE plant_id = ${plantId} FOR UPDATE`;

      await expect(waiting).rejects.toThrow(/lock timeout/);
      expect(Date.now() - started).toBeGreaterThanOrEqual(9_500);
      expect(Date.now() - started).toBeLessThan(15_000);
    } finally {
      release();
      await holding;
      await holder.$disconnect();
    }
  }, 25_000);

  it('URL 에 연결 수가 없으면 연결을 20개까지만 연다', async () => {
    const service = serviceWith((url) => url.searchParams.delete('connection_limit'));
    try {
      const pids = await Promise.all(
        Array.from({ length: 30 }, () => service.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid FROM pg_sleep(0.5)`),
      );

      expect(new Set(pids.map(([row]) => row.pid)).size).toBe(20);
    } finally {
      await service.$disconnect();
    }
  });

  it('연결이 2초 넘게 모자라도 트랜잭션이 기다렸다가 시작한다', async () => {
    const service = serviceWith((url) => url.searchParams.set('connection_limit', '1'));
    try {
      const holding = service.$queryRaw`SELECT 1 FROM pg_sleep(3)`.then(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 200));

      await expect(service.$transaction((tx) => tx.$queryRaw`SELECT 1 AS one`)).resolves.toEqual([{ one: 1 }]);
      await holding;
    } finally {
      await service.$disconnect();
    }
  });

  it('URL 에 적은 값은 그대로 두고 빠진 것만 더한다', async () => {
    const service = serviceWith((url) => url.searchParams.set('options', '-c statement_timeout=5min'));
    try {
      const [row] = await service.$queryRaw<{ statement: string; lock: string }[]>`
        SELECT current_setting('statement_timeout') AS statement, current_setting('lock_timeout') AS lock`;

      expect(row).toEqual({ statement: '5min', lock: '10s' });
    } finally {
      await service.$disconnect();
    }
  });

  it('서버를 닫으면 DB 연결이 남지 않는다 — 실행기가 닫히면서 잠금을 놓아도 다시 열지 않는다', async () => {
    const name = `close-${String(process.pid)}`;
    const original = process.env.DATABASE_URL as string;
    const url = new URL(original);
    url.searchParams.set('application_name', name);
    process.env.DATABASE_URL = url.toString();
    const opened = async (): Promise<number> => {
      const [row] = await prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = ${name}`;
      return row.n;
    };
    try {
      const other = (await Test.createTestingModule({ imports: [AppModule] }).compile()).createNestApplication();
      await other.init();
      await other.get(PrismaService).$queryRaw`SELECT 1`;
      expect(await opened()).toBeGreaterThan(0);

      await other.close();
      expect(await opened()).toBe(0);
    } finally {
      process.env.DATABASE_URL = original;
    }
  });
});
