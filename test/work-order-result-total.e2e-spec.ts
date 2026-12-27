/**
 * W/O 의 양품 합(`production.work_order_result_total`) — DB 트리거가 맞춘 값이 실적에서 센 값과 늘 같다. ERP W/O 목록과 계획 수량이 이 값을 읽는다.
 */
import { INestApplication } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture } from './support/final-close-fixture';
import { untilLockWaits, whileLocked } from './support/lock-wait';

const AT = (hour: number) => `2026-12-21T${String(hour).padStart(2, '0')}:00:00.000Z`;
const MIGRATION = join(__dirname, '..', 'prisma', 'migrations', '20261227100000_work_order_result_total', 'migration.sql');
class Rollback extends Error {}
type Db = Pick<Prisma.TransactionClient, '$queryRaw'>;

describe('W/O 양품 합 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, `WRT${randomUUID().slice(0, 4).toUpperCase()}`, ['W-01-10', 'P-02-06', 'W-02-06']);
    await fx.setup();
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  const saved = async (workOrderId: bigint) =>
    (await prisma.work_order_result_total.findUnique({ where: { work_order_id: workOrderId } }))?.good_qty.toNumber() ?? null;
  /** 저장값이 실적에서 센 값과 다른 W/O 수. */
  const mismatches = async (db: Db): Promise<number> => (await db.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n FROM production.work_order w LEFT JOIN production.work_order_result_total t ON t.work_order_id = w.work_order_id
     WHERE COALESCE(t.good_qty, 0) <> (SELECT COALESCE(sum(r.good_qty), 0) FROM production.production_result r WHERE r.work_order_id = w.work_order_id
       AND NOT EXISTS (SELECT 1 FROM production.production_result c WHERE c.corrects_production_result_id = r.production_result_id))`)[0].n;
  const rewrite = (resultId: number, action: 'correct' | 'cancel', body: object) => fx.http().post(`/api/production/production-results/${resultId}:${action}`)
    .set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.wip.workerNo).send(body).expect(201);
  /** 앱의 W/O 잠금을 거치지 않고 실적 한 줄을 더한다 — 있던 줄을 베낀다. */
  const copyResult = (db: Pick<Prisma.TransactionClient, 'production_result'>, resultId: number, good: number, sequence: number) =>
    db.production_result.findUniqueOrThrow({ where: { production_result_id: resultId } }).then(({ production_result_id: _, ...row }) =>
      db.production_result.create({ data: { ...row, good_qty: good, result_sequence: sequence, production_result_no: randomUUID(), idempotency_key: randomUUID() } }));
  async function recorded(good: number) {
    const { workOrderId, slots } = await fx.released('x_10', 100, 2);
    const { body } = await fx.result(workOrderId, slots[0].lot_id, good, AT(1)).expect(201);
    return { workOrderId, slots, resultId: Number(body.productionResultId) };
  }

  it('등록하면 더하고, 정정하면 정정본만 세고, 취소하면 뺀다', async () => {
    const { workOrderId, slots, resultId } = await recorded(30);
    expect(await saved(workOrderId)).toBe(30);
    const second = await fx.result(workOrderId, slots[1].lot_id, 50, AT(2), 5).expect(201);
    expect(await saved(workOrderId)).toBe(80);
    await rewrite(resultId, 'correct', { reasonCode: 'MISENTRY', goodQty: 20 });
    expect(await saved(workOrderId)).toBe(70);
    await rewrite(Number(second.body.productionResultId), 'cancel', { reasonCode: 'DUPLICATE_ENTRY' });
    expect(await saved(workOrderId)).toBe(20);
    expect(await mismatches(prisma)).toBe(0);
  });

  it('같은 W/O 에 실적 둘이 동시에 들어와도 둘 다 센다', async () => {
    const { workOrderId, resultId } = await recorded(30);
    await whileLocked(prisma, (tx) => copyResult(tx as Prisma.TransactionClient, resultId, 7, 91), async (release) => {
      const other = copyResult(prisma, resultId, 11, 92);
      await untilLockWaits(prisma, 1);
      release();
      await other;
    });
    expect(await saved(workOrderId)).toBe(48);
  });

  it('마감된 W/O 의 실적을 손으로 고치거나 지워도 맞춘다 — W/O 의 수정 시각은 그대로다', async () => {
    const { workOrderId, resultId } = await recorded(30);
    const extra = await copyResult(prisma, resultId, 5, 91);
    await prisma.work_order.update({ where: { work_order_id: workOrderId }, data: { status_code: 'CLOSED', closed_at: new Date() } });
    const { updated_at: before } = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } });
    await prisma.production_result.update({ where: { production_result_id: resultId }, data: { good_qty: 33 } });
    expect(await saved(workOrderId)).toBe(38);
    await prisma.production_result.delete({ where: { production_result_id: extra.production_result_id } });
    expect(await saved(workOrderId)).toBe(33);
    expect((await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } })).updated_at).toEqual(before);
  });

  it('마이그레이션의 채우기 — 지난 실적에서 센 값과 차이가 없다', async () => {
    const { workOrderId, resultId } = await recorded(30);
    await rewrite(resultId, 'correct', { reasonCode: 'MISENTRY', goodQty: 12 });
    const sql = readFileSync(MIGRATION, 'utf8');
    const at = sql.indexOf('INSERT INTO production.work_order_result_total (work_order_id, good_qty)\nSELECT');
    const fill = sql.slice(at, sql.indexOf(';', at));
    await prisma.$transaction(async (tx) => {
      await tx.work_order_result_total.deleteMany();
      expect(await mismatches(tx)).toBeGreaterThan(0);
      await tx.$executeRawUnsafe(fill);
      expect(await mismatches(tx)).toBe(0);
      expect((await tx.work_order_result_total.findUniqueOrThrow({ where: { work_order_id: workOrderId } })).good_qty.toNumber()).toBe(12);
      throw new Rollback();
    }).catch((error: unknown) => { if (!(error instanceof Rollback)) throw error; });
  });

  it('실적 표를 통째로 비우면 합도 비운다', async () => {
    await recorded(30);
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`TRUNCATE production.production_result CASCADE`;
      expect(await tx.work_order_result_total.count()).toBe(0);
      throw new Rollback();
    }).catch((error: unknown) => { if (!(error instanceof Rollback)) throw error; });
  });
});
