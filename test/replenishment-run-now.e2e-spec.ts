/**
 * 생산 창고 자동 보충 지금 실행 `POST /logistics/replenishment-settings/warehouses/{warehouseId}:run`(피처 004 ·
 * omf-all-around#230 후속). 러너와 같은 창고 한 개 실행을 지금 시각으로 돌린다 — 판단 자체는 러너 묶음이 본다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import Ajv2020 from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { localDate } from '../src/planning/production-plan/plan-window';
import { PrismaService } from '../src/prisma/prisma.service';
import { Place, ReplenishmentFixture } from './support/replenishment-fixture';

const PREFIX = `RRW${randomUUID().slice(0, 6)}`;
const HANOI = 'Asia/Ho_Chi_Minh';

const contract = JSON.parse(readFileSync(join(__dirname, '../contracts/logistics-01자재창고.json'), 'utf8')) as object;
const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
for (const format of ['int64', 'int32', 'double', 'float', 'binary', 'password']) ajv.addFormat(format, true);
ajv.addSchema(contract, 'https://omf-mes.invalid/contract');
const run200 = ajv.compile({
  $ref: 'https://omf-mes.invalid/contract#/paths/~1logistics~1replenishment-settings~1warehouses~1{warehouseId}:run/post/responses/200/content/application~1json/schema',
});

describe('생산 창고 자동 보충 지금 실행 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: ReplenishmentFixture;
  const w: Record<string, Place> = {};
  let today: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new ReplenishmentFixture(app, prisma, PREFIX);
    await fx.setup();
    fx.ids.p1 = await fx.plant('P1', HANOI);
    for (const key of ['PROD', 'BROKEN', 'MAT', 'GEN']) w[key] = await fx.warehouse(fx.ids.p1, key);
    await fx.department('D1', [w.PROD.warehouseId, w.BROKEN.warehouseId]);
    // 실패하는 창고 — 나뉜 창고인데 적치 대기 위치가 없다(도착 위치를 풀지 못한다).
    await prisma.location.deleteMany({ where: { warehouse_id: w.BROKEN.warehouseId, system_role_code: 'PUTAWAY_STAGING' } });
    await fx.stock(w.MAT, 'X', 500);
    await fx.stock(w.MAT, 'Z', 500);
    await prisma.replenishment_item.createMany({
      data: [
        { warehouse_id: w.PROD.warehouseId, item_id: fx.items.X, reorder_point_qty: 50, target_qty: 100, source_warehouse_id: w.MAT.warehouseId },
        { warehouse_id: w.BROKEN.warehouseId, item_id: fx.items.Z, reorder_point_qty: 50, target_qty: 100, source_warehouse_id: w.MAT.warehouseId },
      ],
    });
    // 오늘 정해진 시각 실행은 이미 돌았다(PROD 는 성공 · BROKEN 은 실패) — 시각을 바꿔도 내일부터라 지금 실행이 필요한 자리다.
    today = localDate(new Date(), HANOI);
    for (const [warehouse, status] of [['PROD', 'DONE'], ['BROKEN', 'FAILED']] as const) {
      await prisma.replenishment_run.create({
        data: { warehouse_id: w[warehouse].warehouseId, run_date: new Date(`${today}T00:00:00Z`), finished_at: new Date(), status_code: status },
      });
    }
  });

  afterAll(async () => {
    await fx.cleanup();
    await app.close();
  });

  const runNow = (place: Place, key = randomUUID()) =>
    request(app.getHttpServer())
      .post(`/api/logistics/replenishment-settings/warehouses/${place.warehouseId}:run`)
      .set('Cookie', fx.replenishmentCookie)
      .set('Idempotency-Key', key);
  const runsOf = (place: Place) =>
    prisma.replenishment_run.findMany({ where: { warehouse_id: place.warehouseId }, orderBy: { replenishment_run_id: 'asc' } });

  it('지금 실행 — 오늘 이미 돌았어도 이 창고만 지금 돌리고 MANUAL 기록과 실행한 사람 이름을 돌려준다', async () => {
    const res = await runNow(w.PROD).expect(200);

    expect(run200(res.body)).toBe(true);
    expect(res.body).toMatchObject({
      productionWarehouseId: Number(w.PROD.warehouseId), runDate: today, status: 'DONE', triggerCode: 'MANUAL', triggeredByUserName: '보충',
      checkedItemCount: 1, createdRequestCount: 1,
    });
    expect(res.body.lines).toEqual([expect.objectContaining({ itemId: Number(fx.items.X), resultCode: 'CREATED', requestedQty: 100 })]);
    expect((await runsOf(w.PROD)).map((r) => r.trigger_code)).toEqual(['SCHEDULED', 'MANUAL']);
    expect(await runsOf(w.BROKEN)).toHaveLength(1);
  });

  it('지금 실행 — 같은 날 여러 번 돌고, 진행 중 보충 품목은 IN_PROGRESS 로 건너뛴다', async () => {
    const res = await runNow(w.PROD).send({}).expect(200);

    expect(res.body).toMatchObject({ triggerCode: 'MANUAL', createdRequestCount: 0 });
    expect(res.body.lines).toEqual([expect.objectContaining({ itemId: Number(fx.items.X), resultCode: 'IN_PROGRESS' })]);
    expect(await runsOf(w.PROD)).toHaveLength(3);
  });

  it('지금 실행 — 생산 창고가 아니면 400 INVALID 다', async () => {
    const res = await runNow(w.GEN).expect(400);

    expect(res.body.errors[0]).toMatchObject({ field: 'warehouseId', code: 'INVALID' });
    expect(await runsOf(w.GEN)).toEqual([]);
  });

  it('지금 실행 — 같은 창고가 돌고 있으면 409 REPLENISHMENT_RUNNING 이고 기록을 남기지 않는다', async () => {
    const before = (await runsOf(w.PROD)).length;
    // 돌고 있는 실행 = 그 창고의 실행 잠금을 쥔 트랜잭션(정해진 시각 러너도 같은 잠금을 기다린다).
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`replenishment-run:${w.PROD.warehouseId}`}, 0))::text`;
      const res = await runNow(w.PROD).expect(409);
      expect(res.body.errors[0]).toMatchObject({ code: 'REPLENISHMENT_RUNNING' });
    });

    expect(await runsOf(w.PROD)).toHaveLength(before);
  });

  it('지금 실행 — 같은 멱등키 재전송은 다시 돌지 않고 처음 기록을 돌려준다', async () => {
    const key = randomUUID();
    const first = await runNow(w.PROD, key).expect(200);
    const count = (await runsOf(w.PROD)).length;

    const again = await runNow(w.PROD, key).expect(200);

    expect(again.body).toEqual(first.body);
    expect(await runsOf(w.PROD)).toHaveLength(count);
  });

  it('지금 실행 — 실행 중 오류는 FAILED 기록을 남기고 200 으로 돌려준다 — 그날 정해진 시각 실패 기록이 있어도', async () => {
    const res = await runNow(w.BROKEN).expect(200);

    expect(res.body).toMatchObject({ status: 'FAILED', triggerCode: 'MANUAL', triggeredByUserName: '보충', createdRequestCount: 0, lines: [] });
    expect(res.body.errorText).toMatch(/PUTAWAY_STAGING/);
    expect((await runsOf(w.BROKEN)).map((r) => [r.trigger_code, r.status_code])).toEqual([['SCHEDULED', 'FAILED'], ['MANUAL', 'FAILED']]);
  });
});
