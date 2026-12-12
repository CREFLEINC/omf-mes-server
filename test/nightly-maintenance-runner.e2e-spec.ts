/**
 * 새벽 유지 작업(성능 #1395 2단계 2-1b) — 보관 정리. 앱의 러너는 global-setup 이 끄고(`NIGHTLY_MAINTENANCE_ENABLED='false'`),
 * 시험이 러너를 직접 만들어 `tick(now)` 로 시각을 움직인다. 지우는 경계는 DB 의 `now()` 라 행 시각은 DB 기준으로 넣는다.
 * 같은 DB 의 다른 검사 행도 지워질 수 있으니 건수가 아니라 이 검사가 넣은 행만 본다.
 */
import { randomUUID } from 'node:crypto';

import { Logger } from '@nestjs/common';

import { NightlyMaintenanceRunner, StepReport } from '../src/app/nightly-maintenance/nightly-maintenance.runner';
import { SyncLease } from '../src/integration/erp/sync-lease';
import { zonedToUtc } from '../src/planning/production-plan/plan-window';
import { PrismaService } from '../src/prisma/prisma.service';

const PREFIX = 'E2NM';
const HANOI = 'Asia/Ho_Chi_Minh';
const SEOUL = 'Asia/Seoul';
const DAY = '2030-01-10';
const NEXT_DAY = '2030-01-11';
const at = (day: string, time: string, timezone = HANOI): Date => zonedToUtc(day, time, timezone);
const always = { acquire: async () => true, release: async () => undefined };

describe('새벽 유지 작업 — 보관 정리 (e2e)', () => {
  let prisma: PrismaService;
  const ids: Record<string, bigint> = {};

  const runner = (lease: Pick<SyncLease, 'acquire' | 'release'> = always, batchSize?: number): NightlyMaintenanceRunner =>
    new NightlyMaintenanceRunner(true, prisma, lease, batchSize);
  /** 하노이 공장만 보고 창 안(03:00)에 한 번 돈다. */
  const runOnce = async (batchSize?: number): Promise<StepReport[]> => {
    const reports = await runner(always, batchSize).tick(at(DAY, '03:00:00'), [ids.hanoi]);
    if (reports === null) throw new Error('돌지 않았다');
    return reports;
  };
  const reportOf = (reports: StepReport[], step: string): StepReport | undefined => reports.find((r) => r.step === step);

  beforeAll(async () => {
    prisma = new PrismaService();
    await prisma.$connect();
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    await cleanup();
    await makeMasters();
  });

  afterAll(async () => {
    await cleanup();
    await prisma.$disconnect();
  });

  async function makeMasters(): Promise<void> {
    const legal = await prisma.legal_entity.create({
      data: { legal_entity_code: PREFIX, legal_entity_name: PREFIX, country_code: 'VN', timezone_code: HANOI },
    });
    const plant = (code: string, timezone: string) => prisma.plant.create({
      data: { legal_entity_id: legal.legal_entity_id, plant_code: code, plant_name: code, timezone_code: timezone },
    });
    ids.hanoi = (await plant(`${PREFIX}-HAN`, HANOI)).plant_id;
    ids.seoul = (await plant(`${PREFIX}-SEL`, SEOUL)).plant_id;
  }

  async function cleanup(): Promise<void> {
    await prisma.idempotency_record.deleteMany({ where: { request_fingerprint: PREFIX } });
    await prisma.plant.deleteMany({ where: { plant_code: { startsWith: `${PREFIX}-` } } });
    await prisma.legal_entity.deleteMany({ where: { legal_entity_code: PREFIX } });
    await prisma.sync_lease.deleteMany({ where: { lease_name: `${PREFIX}-lease` } });
  }

  /** 만료 시각을 DB 의 지금에서 `offset`(interval) 만큼 옮긴 중복 요청 기록. */
  async function idempotency(offset: string): Promise<string> {
    const key = randomUUID();
    await prisma.$executeRaw`
      INSERT INTO app.idempotency_record (idempotency_key, request_fingerprint, status, response_status, completed_at, expires_at)
      VALUES (${key}::uuid, ${PREFIX}, 'COMPLETED', 200, now(), now() + ${offset}::interval)`;
    return key;
  }

  const idempotencyLeft = async (keys: string[]) =>
    (await prisma.idempotency_record.findMany({ where: { idempotency_key: { in: keys } }, select: { idempotency_key: true } }))
      .map((row) => row.idempotency_key).sort();

  it('중복 요청 기록 — 만료가 지난 것만 지운다', async () => {
    // 회차가 도는 사이 DB 시각이 몇 초 흐르므로 경계 양쪽을 1분 띄운다.
    const expired = await idempotency('-1 minute');
    const alive = await idempotency('1 minute');

    const reports = await runOnce();

    expect(reportOf(reports, 'purgeExpiredIdempotency')?.failure).toBeUndefined();
    expect(await idempotencyLeft([expired, alive])).toEqual([alive]);
  });

  it('묶음 크기보다 많은 행도 끝까지 지운다', async () => {
    const keys: string[] = [];
    for (let i = 0; i < 7; i += 1) keys.push(await idempotency('-1 hour'));

    const reports = await runOnce(3);

    expect(reports.map((r) => r.failure)).toEqual(reports.map(() => undefined));
    expect(await idempotencyLeft(keys)).toEqual([]);
    expect(reportOf(reports, 'purgeExpiredIdempotency')?.count).toBeGreaterThanOrEqual(7);
  });

  it('공장 현지 03:00 이상 06:00 미만에만 돌고, 같은 날 두 번째 회차는 돌지 않는다 · 다음 날 다시 돈다', async () => {
    expect(await runner().tick(at(DAY, '02:59:59'), [ids.hanoi])).toBeNull();
    expect(await runner().tick(at(DAY, '06:00:00'), [ids.hanoi])).toBeNull();

    const once = runner();
    expect(await once.tick(at(DAY, '03:00:00'), [ids.hanoi])).not.toBeNull();
    expect(await once.tick(at(DAY, '05:59:00'), [ids.hanoi])).toBeNull();
    expect(await once.tick(at(NEXT_DAY, '03:00:00'), [ids.hanoi])).not.toBeNull();
  });

  it('시간대가 다른 공장 — 먼저 창에 든 공장에서 한 번 돌고, 같은 날 다른 공장의 창에서는 다시 돌지 않는다', async () => {
    const both = runner();
    // 서울 03:00 = 하노이 01:00 — 서울 창에서 돈다.
    expect(await both.tick(at(DAY, '03:00:00', SEOUL), [ids.hanoi, ids.seoul])).not.toBeNull();
    expect(await both.tick(at(DAY, '03:30:00', HANOI), [ids.hanoi, ids.seoul])).toBeNull();
  });

  it('리스를 다른 인스턴스가 쥐면 돌지 않는다', async () => {
    const expired = await idempotency('-1 minute');
    const other = new SyncLease(prisma, `${PREFIX}-lease`);
    const mine = new SyncLease(prisma, `${PREFIX}-lease`);
    expect(await other.acquire()).toBe(true);

    expect(await runner(mine).tick(at(DAY, '03:00:00'), [ids.hanoi])).toBeNull();
    expect(await idempotencyLeft([expired])).toEqual([expired]);

    await other.release();
    expect(await runner(mine).tick(at(DAY, '03:00:00'), [ids.hanoi])).not.toBeNull();
    expect(await idempotencyLeft([expired])).toEqual([]);
    await mine.release();
  });

  it('잠긴 행 — 다른 연결이 잡고 있는 기록은 기다리지 않고 건너뛴다', async () => {
    const lockedKey = await idempotency('-1 minute');
    const freeKey = await idempotency('-1 minute');
    const holder = new PrismaService();
    await holder.$connect();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const ready = new Promise<void>((resolve) => { locked = resolve; });
    const holding = holder.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM app.idempotency_record WHERE idempotency_key = ${lockedKey}::uuid FOR UPDATE`;
      locked();
      await gate;
    }, { timeout: 30_000 });

    try {
      await ready;
      const startedAt = Date.now();
      const reports = await runOnce();

      expect(reportOf(reports, 'purgeExpiredIdempotency')?.failure).toBeUndefined();
      expect(await idempotencyLeft([lockedKey, freeKey])).toEqual([lockedKey]);
      expect(Date.now() - startedAt).toBeLessThan(2_000);
    } finally {
      release();
      await holding;
      await holder.$disconnect();
    }
  });
});
