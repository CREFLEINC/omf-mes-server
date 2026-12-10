/**
 * 생산 창고 자동 보충 켜고 끄기 `PUT /logistics/replenishment-settings/warehouses/{warehouseId}/auto`(사용자 결정 2026-12-10).
 * 정해진 시각 실행이 켠 창고만 도는지는 러너 묶음이 본다. 여기서는 시작일 · 지금 실행 · 기록을 본다 — 시각은 실제 지금이라
 * 「지났다」는 실행 시각 00:00, 「아직이다」는 23:59 로 만든다.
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
import { DocumentStateService } from '../src/core/document-state';
import { addDays } from '../src/core/calendar/working-day';
import { ReplenishmentCreator } from '../src/core/material-issue/replenishment-create';
import { NumberingService } from '../src/core/numbering';
import { PickingHandoverNotifier } from '../src/core/picking';
import { ReplenishmentRunner } from '../src/logistics/replenishment/replenishment.runner';
import { localDate } from '../src/planning/production-plan/plan-window';
import { PrismaService } from '../src/prisma/prisma.service';
import { Place, ReplenishmentFixture } from './support/replenishment-fixture';

const PREFIX = `RRA${randomUUID().slice(0, 6)}`;
const HANOI = 'Asia/Ho_Chi_Minh';

const contract = JSON.parse(readFileSync(join(__dirname, '../contracts/logistics-01자재창고.json'), 'utf8')) as object;
const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
for (const format of ['int64', 'int32', 'double', 'float', 'binary', 'password']) ajv.addFormat(format, true);
ajv.addSchema(contract, 'https://omf-mes.invalid/contract');
const auto200 = ajv.compile({
  $ref: 'https://omf-mes.invalid/contract#/paths/~1logistics~1replenishment-settings~1warehouses~1{warehouseId}~1auto/put/responses/200/content/application~1json/schema',
});
const history200 = ajv.compile({
  $ref: 'https://omf-mes.invalid/contract#/paths/~1logistics~1replenishment-settings~1warehouses~1{warehouseId}~1history/get/responses/200/content/application~1json/schema',
});
const settings200 = ajv.compile({ $ref: 'https://omf-mes.invalid/contract#/paths/~1logistics~1replenishment-settings/get/responses/200/content/application~1json/schema' });

describe('생산 창고 자동 보충 켜고 끄기 (e2e)', () => {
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
    for (const key of ['EARLY', 'LATE', 'NOW', 'BUSY', 'HIST', 'MAT']) w[key] = await fx.warehouse(fx.ids.p1, key);
    await fx.department('D1', ['EARLY', 'LATE', 'NOW', 'BUSY', 'HIST'].map((key) => w[key].warehouseId));
    await fx.stock(w.MAT, 'X', 500);
    await prisma.replenishment_item.create({
      data: { warehouse_id: w.NOW.warehouseId, item_id: fx.items.X, reorder_point_qty: 50, target_qty: 100, source_warehouse_id: w.MAT.warehouseId },
    });
    // 「아직이다」(23:59) · 「지났다」(00:00) — NOW 창고도 지났다. 오늘부터로 켜면 정해진 시각 실행이 곧바로 돌 자리다.
    const runTimes: [string, string | null][] = [['EARLY', '23:59'], ['LATE', '00:00'], ['NOW', '00:00'], ['BUSY', null]];
    for (const [key, runTime] of runTimes) await prisma.replenishment_warehouse_setting.create({ data: { warehouse_id: w[key].warehouseId, run_time: runTime } });
    today = localDate(new Date(), HANOI);
  });

  afterAll(async () => {
    await fx.cleanup();
    await app.close();
  });

  const setAuto = (place: Place, body: object) =>
    request(app.getHttpServer())
      .put(`/api/logistics/replenishment-settings/warehouses/${place.warehouseId}/auto`)
      .set('Cookie', fx.replenishmentCookie)
      .set('Idempotency-Key', randomUUID())
      .send(body);
  const versionOf = async (place: Place) =>
    (await prisma.replenishment_warehouse_setting.findUniqueOrThrow({ where: { warehouse_id: place.warehouseId } })).version_no;
  const changesOf = (place: Place) =>
    prisma.replenishment_setting_change.findMany({ where: { warehouse_id: place.warehouseId }, orderBy: { replenishment_setting_change_id: 'asc' } });
  const runsOf = (place: Place) =>
    prisma.replenishment_run.findMany({ where: { warehouse_id: place.warehouseId }, orderBy: { replenishment_run_id: 'asc' } });
  const runnerTick = () =>
    new ReplenishmentRunner(
      true,
      prisma,
      { acquire: async () => true, release: async () => undefined },
      new ReplenishmentCreator(app.get(DocumentStateService), app.get(PickingHandoverNotifier)),
      app.get(NumberingService),
    ).tick(new Date());

  it('오늘부터 켜기 — 실행 시각 전이면 시작일이 오늘이고, 바꾼 사람 · 켬 기록이 남으며 GET 에 비상 스위치와 함께 실린다', async () => {
    const res = await setAuto(w.EARLY, { enabled: true, start: 'TODAY', versionNo: await versionOf(w.EARLY) }).expect(200);

    expect(auto200(res.body)).toBe(true);
    expect(res.body).toMatchObject({ warehouse: { autoEnabled: true, autoFrom: today, autoChangedByName: '보충', runTime: '23:59' }, run: null });
    expect((await changesOf(w.EARLY)).map((c) => [c.change_code, c.start_code, c.auto_from?.toISOString().slice(0, 10)])).toEqual([['AUTO_ON', 'TODAY', today]]);

    const settings = await request(app.getHttpServer()).get('/api/logistics/replenishment-settings').query({ plantId: Number(fx.ids.p1) }).set('Cookie', fx.replenishmentCookie).expect(200);
    expect(settings200(settings.body)).toBe(true);
    // 시험 환경은 REPLENISHMENT_ENABLED=false 다(global-setup).
    expect(settings.body.serverEnabled).toBe(false);
    const byId = new Map(settings.body.warehouses.map((x: { warehouseId: number }) => [x.warehouseId, x]));
    expect(byId.get(Number(w.EARLY.warehouseId))).toMatchObject({ autoEnabled: true, autoFrom: today });
    expect(byId.get(Number(w.LATE.warehouseId))).toMatchObject({ autoEnabled: false, autoFrom: null, autoChangedAt: null, autoChangedByName: null });
  });

  it('오늘 실행 시각이 지났으면 오늘부터 켜기는 409 REPLENISHMENT_RUN_TIME_PASSED 이고 아무것도 바뀌지 않는다', async () => {
    const version = await versionOf(w.LATE);

    const res = await setAuto(w.LATE, { enabled: true, start: 'TODAY', versionNo: version }).expect(409);

    expect(res.body.errors[0]).toMatchObject({ code: 'REPLENISHMENT_RUN_TIME_PASSED' });
    expect(res.body.errors[0].message).toContain('00:00');
    expect(await prisma.replenishment_warehouse_setting.findUniqueOrThrow({ where: { warehouse_id: w.LATE.warehouseId } })).toMatchObject({
      auto_enabled: false, auto_from: null, version_no: version,
    });
    expect(await changesOf(w.LATE)).toEqual([]);
  });

  it('내일부터 켜기 — 시작일이 내일이고 지금은 돌리지 않으며, 정해진 시각이 지나 있어도 오늘은 돌지 않는다', async () => {
    const res = await setAuto(w.LATE, { enabled: true, start: 'TOMORROW', versionNo: await versionOf(w.LATE) }).expect(200);

    expect(res.body).toMatchObject({ warehouse: { autoEnabled: true, autoFrom: addDays(today, 1) }, run: null });
    await runnerTick();
    expect(await runsOf(w.LATE)).toEqual([]);
  });

  it('지금 한 번 실행하고 내일부터 — 수동 실행 기록을 돌려주고, 정해진 시각이 지나 있어도 오늘 정해진 시각 실행은 겹쳐 돌지 않는다', async () => {
    const res = await setAuto(w.NOW, { enabled: true, start: 'NOW', versionNo: await versionOf(w.NOW) }).expect(200);

    expect(auto200(res.body)).toBe(true);
    expect(res.body.warehouse).toMatchObject({ autoEnabled: true, autoFrom: addDays(today, 1), lastRun: { triggerCode: 'MANUAL', runDate: today } });
    expect(res.body.run).toMatchObject({ triggerCode: 'MANUAL', triggeredByUserName: '보충', status: 'DONE', createdRequestCount: 1 });
    await runnerTick();
    expect((await runsOf(w.NOW)).map((r) => r.trigger_code)).toEqual(['MANUAL']);
    expect((await changesOf(w.NOW)).map((c) => c.start_code)).toEqual(['NOW']);
  });

  it('지금 한 번 실행하고 내일부터 — 같은 창고가 돌고 있으면 켜기만 남기고 run 은 null 이다', async () => {
    const version = await versionOf(w.BUSY);
    let body: { warehouse: { autoEnabled: boolean; autoFrom: string }; run: unknown } | undefined;
    // 돌고 있는 실행 = 그 창고의 실행 잠금을 쥔 트랜잭션.
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`replenishment-run:${w.BUSY.warehouseId}`}, 0))::text`;
      body = (await setAuto(w.BUSY, { enabled: true, start: 'NOW', versionNo: version }).expect(200)).body;
    });

    expect(body).toMatchObject({ warehouse: { autoEnabled: true, autoFrom: addDays(today, 1) }, run: null });
    expect(await runsOf(w.BUSY)).toEqual([]);
  });

  it('끄기 — 시작일이 비고 끔 기록이 남는다', async () => {
    const res = await setAuto(w.EARLY, { enabled: false, versionNo: await versionOf(w.EARLY) }).expect(200);

    expect(res.body).toMatchObject({ warehouse: { autoEnabled: false, autoFrom: null, autoChangedByName: '보충' }, run: null });
    expect((await changesOf(w.EARLY)).map((c) => [c.change_code, c.start_code, c.auto_from])).toEqual([
      ['AUTO_ON', 'TODAY', expect.any(Date)],
      ['AUTO_OFF', null, null],
    ]);
  });

  it('start 는 켤 때만 — 켤 때 빠지면 400 REQUIRED, 끌 때 보내면 400 INVALID', async () => {
    const version = await versionOf(w.EARLY);

    const missing = await setAuto(w.EARLY, { enabled: true, versionNo: version }).expect(400);
    const extra = await setAuto(w.EARLY, { enabled: false, start: 'TOMORROW', versionNo: version }).expect(400);

    expect(missing.body.errors[0]).toMatchObject({ field: 'start', code: 'REQUIRED' });
    expect(extra.body.errors[0]).toMatchObject({ field: 'start', code: 'INVALID' });
    expect(await versionOf(w.EARLY)).toBe(version);
  });

  it('기록 — 실행 줄과 설정 줄(실행 시각 변경 · 켬 · 끔)이 시간 역순으로 섞이고, 같은 시각으로 다시 저장하면 남기지 않는다', async () => {
    const putRunTime = async (runTime: string) =>
      request(app.getHttpServer())
        .put(`/api/logistics/replenishment-settings/warehouses/${w.HIST.warehouseId}`)
        .set('Cookie', fx.replenishmentCookie)
        .set('Idempotency-Key', randomUUID())
        // 설정 행이 아직 없으면 판 번호 0 으로 보낸다.
        .send({ runTime, versionNo: (await prisma.replenishment_warehouse_setting.findUnique({ where: { warehouse_id: w.HIST.warehouseId } }))?.version_no ?? 0 })
        .expect(200);
    await putRunTime('10:00');
    await putRunTime('10:00');
    await setAuto(w.HIST, { enabled: true, start: 'NOW', versionNo: await versionOf(w.HIST) }).expect(200);
    await setAuto(w.HIST, { enabled: false, versionNo: await versionOf(w.HIST) }).expect(200);
    const history = (query: object) =>
      request(app.getHttpServer())
        .get(`/api/logistics/replenishment-settings/warehouses/${w.HIST.warehouseId}/history`)
        .query(query)
        .set('Cookie', fx.replenishmentCookie)
        .expect(200);

    const res = await history({});

    expect(history200(res.body)).toBe(true);
    expect(res.body.page.total).toBe(4);
    expect(res.body.items.map((row: { kind: string; changeCode: string | null; triggerCode: string | null }) => [row.kind, row.changeCode ?? row.triggerCode])).toEqual([
      ['SETTING', 'AUTO_OFF'],
      ['RUN', 'MANUAL'],
      ['SETTING', 'AUTO_ON'],
      ['SETTING', 'RUN_TIME'],
    ]);
    expect(res.body.items[1]).toMatchObject({ userName: '보충', status: 'DONE', createdRequestCount: 0, changeCode: null });
    expect(res.body.items[2]).toMatchObject({ userName: '보충', startCode: 'NOW', autoFrom: addDays(today, 1), replenishmentRunId: null });
    expect(res.body.items[3]).toMatchObject({ runTimeBefore: null, runTimeAfter: '10:00' });
    expect((await history({ page: 2, size: 3 })).body.items.map((row: { changeCode: string }) => row.changeCode)).toEqual(['RUN_TIME']);
  });
});
