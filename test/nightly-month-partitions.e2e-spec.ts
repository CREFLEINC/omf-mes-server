/**
 * 새벽 유지 작업 — 월별 칸 3달 앞 만들기·DEFAULT 행 경고(성능 #1395 2-2b). 러너는 자기 연결로 커밋하므로 칸을 실제로 지우고
 * 시험한다. 같은 일꾼 DB 를 `db-monthly-partitions` 도 쓰니 시험마다 앞뒤로 칸을 3달 앞까지 채워 두고, 넣은 원장 행은 뺀다.
 * 함수의 「이번 달」은 DB 의 now() 다 — 시험이 움직이는 tick 시각과 상관없다.
 */
import { Logger } from '@nestjs/common';

import { NightlyMaintenanceRunner, StepReport } from '../src/app/nightly-maintenance/nightly-maintenance.runner';
import { zonedToUtc } from '../src/planning/production-plan/plan-window';
import { PrismaService } from '../src/prisma/prisma.service';

const PREFIX = 'E2NP';
const HANOI = 'Asia/Ho_Chi_Minh';
const LEDGER = 'inventory.inventory_transaction';
const AUDIT = 'audit.audit_event';
const STEP = 'ensureMonthPartitions';
const always = { acquire: async () => true, release: async () => undefined };

describe('새벽 유지 작업 — 월별 칸 만들기 (e2e)', () => {
  let prisma: PrismaService;
  let plantId: bigint;
  /** DB 기준 3달 뒤 달 — 함수가 만드는 가장 먼 칸이라 다른 시험 행이 들어 있을 일이 없다. */
  let far: { ym: string; mid: string };
  let log: jest.SpyInstance;
  let warn: jest.SpyInstance;

  const tick = async (): Promise<StepReport[]> => {
    const reports = await new NightlyMaintenanceRunner(true, prisma, always).tick(zonedToUtc('2030-01-10', '03:00:00', HANOI), [plantId]);
    if (reports === null) throw new Error('돌지 않았다');
    return reports;
  };
  const reportOf = (reports: StepReport[], step: string) => reports.find((r) => r.step === step);
  const partitions = async (parent: string) => (await prisma.$queryRawUnsafe<{ name: string }[]>(
    `SELECT inhrelid::regclass::text AS name FROM pg_inherits WHERE inhparent = $1::text::regclass`, parent)).map((r) => r.name);
  /** 거래를 가리키는 FK 가 있어 바로 DROP 하지 못한다 — 떼어 낸 뒤 지운다. 행이 든 칸은 지우지 않는다. */
  const dropFar = async (parent: string) => {
    const part = `${parent}_p${far.ym}`;
    const [{ n }] = await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${part}`);
    if (n !== 0) throw new Error(`${part} 에 행이 있다`);
    await prisma.$executeRawUnsafe(`ALTER TABLE ${parent} DETACH PARTITION ${part}`);
    await prisma.$executeRawUnsafe(`DROP TABLE ${part}`);
  };
  /** 원장 행은 행 트리거가 지우지 못하게 막는다 — 이 시험이 넣은 행만 트리거를 끄고 뺀다. */
  const removeLedgerRows = () => prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = replica`);
    await tx.$executeRaw`DELETE FROM inventory.inventory_transaction WHERE source_document_type_code = ${PREFIX}`;
  });
  const fillPartitions = () => prisma.$queryRawUnsafe(
    `SELECT app.ensure_month_partitions($1::text::regclass, 3), app.ensure_month_partitions($2::text::regclass, 3)`, LEDGER, AUDIT);
  const warningsOf = (step: string) => warn.mock.calls.map((call) => String(call[0])).filter((line) => line.startsWith(`새벽 유지 ${step} — `));

  beforeAll(async () => {
    prisma = new PrismaService();
    await prisma.$connect();
    log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    await cleanup();
    const legal = await prisma.legal_entity.create({
      data: { legal_entity_code: PREFIX, legal_entity_name: PREFIX, country_code: 'VN', timezone_code: HANOI },
    });
    plantId = (await prisma.plant.create({
      data: { legal_entity_id: legal.legal_entity_id, plant_code: PREFIX, plant_name: PREFIX, timezone_code: HANOI },
    })).plant_id;
    [far] = await prisma.$queryRawUnsafe<{ ym: string; mid: string }[]>(
      `SELECT to_char(m, 'YYYYMM') AS ym, (m + interval '14 days')::date::text AS mid
         FROM (SELECT date_trunc('month', now() AT TIME ZONE 'UTC') + interval '3 months' AS m) t`);
  });

  beforeEach(async () => {
    await fillPartitions();
    log.mockClear();
    warn.mockClear();
  });

  afterEach(async () => {
    await removeLedgerRows();
    await fillPartitions();
  });

  afterAll(async () => {
    await cleanup();
    await prisma.$disconnect();
  });

  async function cleanup(): Promise<void> {
    await prisma.idempotency_record.deleteMany({ where: { request_fingerprint: PREFIX } });
    await prisma.plant.deleteMany({ where: { plant_code: PREFIX } });
    await prisma.legal_entity.deleteMany({ where: { legal_entity_code: PREFIX } });
  }

  it('빠진 3달 뒤 칸을 두 표 모두 다시 만들고, 표마다 만든 칸 수를 남긴다', async () => {
    await dropFar(LEDGER);
    await dropFar(AUDIT);

    const reports = await tick();

    expect([reportOf(reports, STEP)?.count, reportOf(reports, STEP)?.failure]).toEqual([2, undefined]);
    expect(await partitions(LEDGER)).toContain(`${LEDGER}_p${far.ym}`);
    expect(await partitions(AUDIT)).toContain(`${AUDIT}_p${far.ym}`);
    expect(log).toHaveBeenCalledWith(expect.stringContaining(`새벽 유지 ${STEP} — 2건 · ${LEDGER} 1칸 · ${AUDIT} 1칸 · `));
  });

  it('⛔ DEFAULT 에 그 달 행이 있으면 경고 한 줄(행 수·키 범위)을 남기고 그 칸은 만들지 않는다 · 다음 단계는 돈다', async () => {
    await dropFar(LEDGER);
    await prisma.$executeRaw`
      INSERT INTO inventory.inventory_transaction (business_date, transaction_no, transaction_type_code, plant_id, occurred_at,
        source_document_type_code, source_document_id, status_code, idempotency_key)
      VALUES (${far.mid}::date, ${`${PREFIX}-FAR`}, 'RECEIPT', ${plantId}, now(), ${PREFIX}, 1, 'POSTED', ${`${PREFIX}-FAR`})`;

    const reports = await tick();

    expect([reportOf(reports, STEP)?.count, reportOf(reports, STEP)?.failure]).toEqual([0, undefined]);
    expect(await partitions(LEDGER)).not.toContain(`${LEDGER}_p${far.ym}`);
    // 그 달보다 앞은 모두 칸이 있으니 DEFAULT 의 가장 이른 날은 이 행이다.
    expect(warningsOf(STEP).filter((line) => line.includes(`${LEDGER}_default`))).toEqual([
      expect.stringMatching(new RegExp(`^새벽 유지 ${STEP} — DEFAULT 칸 ${LEDGER}_default 에 \\d+행 · business_date ${far.mid} ~ `)),
    ]);
    expect(reports.map((r) => [r.step, r.failure])).toEqual([
      [STEP, undefined], ['purgeExpiredIdempotency', undefined], ['purgeNotifications', undefined], ['purgeInboundMessages', undefined],
      ['purgeClientEvents', undefined],
      ['recordTableSizes', undefined],
    ]);
  });

  it('⛔ 다른 연결이 재고 거래 표를 쥐고 있으면 그 표만 3초 기다리고 접는다 · 감사 칸과 정리 단계는 한다', async () => {
    await dropFar(LEDGER);
    await dropFar(AUDIT);
    const expiredKey = (await prisma.$queryRaw<{ key: string }[]>`
      INSERT INTO app.idempotency_record (idempotency_key, request_fingerprint, status, response_status, completed_at, expires_at)
      VALUES (gen_random_uuid(), ${PREFIX}, 'COMPLETED', 200, now(), now() - interval '1 minute') RETURNING idempotency_key::text AS key`)[0].key;
    const holder = new PrismaService();
    await holder.$connect();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const ready = new Promise<void>((resolve) => { locked = resolve; });
    // 게시 중인 거래와 같은 잠금(부모에 ROW EXCLUSIVE) — 칸을 만드는 ACCESS EXCLUSIVE 와 부딪친다.
    const holding = holder.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`LOCK TABLE ONLY ${LEDGER} IN ROW EXCLUSIVE MODE`);
      locked();
      await gate;
    }, { timeout: 30_000 });

    try {
      await ready;
      const startedAt = Date.now();
      const reports = await tick();
      const elapsed = Date.now() - startedAt;

      expect(reportOf(reports, STEP)).toMatchObject({ count: 1, failure: expect.stringMatching(new RegExp(`^${LEDGER} .*55P03`)) });
      expect(elapsed).toBeGreaterThanOrEqual(3_000);
      expect(elapsed).toBeLessThan(6_000);
      expect(await partitions(LEDGER)).not.toContain(`${LEDGER}_p${far.ym}`);
      expect(await partitions(AUDIT)).toContain(`${AUDIT}_p${far.ym}`);
      expect(reportOf(reports, 'purgeExpiredIdempotency')?.failure).toBeUndefined();
      expect(await prisma.idempotency_record.count({ where: { idempotency_key: expiredKey } })).toBe(0);
    } finally {
      release();
      await holding;
      await holder.$disconnect();
    }
  });
});
