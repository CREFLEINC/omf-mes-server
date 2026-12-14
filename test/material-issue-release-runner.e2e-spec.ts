/**
 * 출고 작업일 00:00 자동 배포 러너(피처 003 · omf-all-around#66 · US3 · US7-7 · FR-022 · SC-001·002).
 *
 * 시각은 `tick(now)` 로만 움직인다. 러너는 DB 의 모든 공장을 돌므로, 여기서는 이 시험이 만든 요청만 본다.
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
import { issueWorkDate } from '../src/core/calendar/issue-work-date';
import { addDays } from '../src/core/calendar/working-day';
import { dynamicShortages } from '../src/core/material-issue/planned-stock';
import { MaterialIssueReleaser } from '../src/core/material-issue/release-request';
import { NumberingService } from '../src/core/numbering';
import { SyncLease } from '../src/integration/erp/sync-lease';
import {
  MATERIAL_ISSUE_RELEASE_LEASE,
  MaterialIssueReleaseRunner,
} from '../src/logistics/material-issue-request/material-issue-release.runner';
import { localDate, zonedToUtc } from '../src/planning/production-plan/plan-window';
import { PrismaService } from '../src/prisma/prisma.service';
import { ItemKey, MaterialIssueFixture } from './support/material-issue-fixture';

const PREFIX = `MIR${randomUUID().slice(0, 6)}`;
const HANOI = 'Asia/Ho_Chi_Minh';
const SEOUL = 'Asia/Seoul';
const DAY_MS = 24 * 60 * 60 * 1000;
const SETTINGS = '/api/logistics/material-issue-release-settings';

const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
for (const format of ['int64', 'int32', 'double', 'float', 'binary', 'password']) ajv.addFormat(format, true);
ajv.addSchema(JSON.parse(readFileSync(join(__dirname, '../contracts/logistics-01자재창고.json'), 'utf8')) as object, 'https://omf-mes.invalid/contract');
const settingSchema = (name: string) => ajv.compile({ $ref: `https://omf-mes.invalid/contract#/components/schemas/${name}` });
const setting200 = settingSchema('MaterialIssueReleaseSetting');
const result200 = settingSchema('MaterialIssueReleaseSettingResult');

describe('00:00 출고 요청 배포 러너 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: MaterialIssueFixture;
  let runner: MaterialIssueReleaseRunner;
  let seq = 0;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    runner = app.get(MaterialIssueReleaseRunner);
    fx = new MaterialIssueFixture(app, prisma, PREFIX);
    await fx.setup();
    fx.ids.p1 = await fx.plant('P1', HANOI);
    fx.ids.p2 = await fx.plant('P2', SEOUL);
    fx.ids.p6 = await fx.plant('P6', HANOI);
    await prisma.operation_policy.create({
      data: { policy_code: 'WEEKLY_WORKING_DAYS', plant_id: fx.ids.p6, value_numeric: 6, effective_from: new Date('2026-01-01T00:00:00Z') },
    });
    // 0시 자동 배포는 공장마다 켠다 — 위 공장들은 켜 두고, 아래 공장들은 켜고 끄기를 본다.
    await prisma.material_issue_release_setting.createMany({
      data: [fx.ids.p1, fx.ids.p2, fx.ids.p6].map((plant_id) => ({ plant_id, auto_enabled: true, auto_from: new Date('2026-01-01T00:00:00Z') })),
    });
    fx.ids.p3 = await fx.plant('P3', HANOI);
    fx.ids.p4 = await fx.plant('P4', HANOI);
    fx.ids.p5 = await fx.plant('P5', HANOI);
    // 켜고 끄기는 생산 창고 보충 화면(W-02-12) 몫이다.
    const role = await prisma.role.findUniqueOrThrow({ where: { role_code: `${PREFIX}-R` } });
    await prisma.role_permission.create({ data: { role_id: role.role_id, permission_code: 'W-02-12' } });
  });

  afterAll(async () => {
    await prisma.sync_lease.deleteMany({ where: { lease_name: MATERIAL_ISSUE_RELEASE_LEASE } });
    await fx.cleanup();
    await app.close();
  });

  /** 생산 창고 하나(재고 `stock`)와 그 창고만 연결한 부서·라인. */
  async function line(plantKey: string, stock: [ItemKey, number][]) {
    const code = `S${++seq}`;
    const at = await fx.warehouse(fx.ids[plantKey.toLowerCase()], `${code}-A`);
    for (const [item, qty] of stock) await fx.stock(at, item, qty);
    const lineId = await fx.line(plantKey, `${code}-L`, await fx.department(`${code}-D`, [at.warehouseId]));
    return { ...at, lineId };
  }

  /** 다음 `weekday` 생산 W/O 를 배포해 대기 요청 하나를 만든다. */
  async function waiting(plantKey: string, at: { lineId: bigint }, operation: string, weekday: number, days = 5) {
    const productionDate = fx.nextWeekday(plantKey, weekday);
    const workOrderId = await fx.workOrder({ plantKey, lineId: at.lineId, operation, productionDate });
    await fx.release(workOrderId).expect(200);
    const [row] = await fx.requests(workOrderId);
    expect(row.status_code).toBe('WAITING');
    return { workOrderId, requestId: row.material_issue_request_id, workDate: issueWorkDate(productionDate, days as 5 | 6) };
  }

  const at = (date: string, time: string, timezone = HANOI) => zonedToUtc(date, time, timezone);
  const status = async (requestId: bigint) =>
    (await prisma.material_issue_request.findUniqueOrThrow({ where: { material_issue_request_id: requestId } })).status_code;

  it('US3-1 출고 작업일 00:00 이 되면 배포 — 피킹 지시·T2, 23:59:59 에는 아직, 두 번 돌려도 그대로', async () => {
    const stock = await line('P1', [['X', 100]]);
    const { requestId, workDate } = await waiting('P1', stock, 'X20', 1);

    await runner.tick(at(new Date(new Date(`${workDate}T00:00:00Z`).getTime() - DAY_MS).toISOString().slice(0, 10), '23:59:59'));
    expect(await status(requestId)).toBe('WAITING');

    await runner.tick(at(workDate, '00:00:30'));
    const row = await prisma.material_issue_request.findUniqueOrThrow({ where: { material_issue_request_id: requestId } });
    expect(row).toMatchObject({ status_code: 'REGISTERED', release_error_text: null });
    expect(row.released_at).not.toBeNull();
    const pickings = await fx.pickings(requestId);
    expect(pickings).toHaveLength(1);
    expect(pickings[0]).toMatchObject({ warehouse_id: stock.warehouseId, status_code: 'REGISTERED', created_by: null });
    expect(await prisma.notification_event.count({ where: { aggregate_type_code: 'PICKING_ORDER', aggregate_id: pickings[0].picking_order_id } })).toBe(1);

    await runner.tick(at(workDate, '00:01:30'));
    expect(await fx.pickings(requestId)).toHaveLength(1);
  });

  it('US3-2 시간대가 다른 두 공장 — 각자의 00:00 에 배포된다', async () => {
    const hanoi = await waiting('P1', await line('P1', [['X', 100]]), 'X20', 2);
    const seoul = await waiting('P2', await line('P2', [['X', 100]]), 'X20', 2);
    expect(seoul.workDate).toBe(hanoi.workDate);

    // 서울 00:00:30 = 하노이 22:00:30(전날)
    await runner.tick(at(seoul.workDate, '00:00:30', SEOUL));
    expect(await status(seoul.requestId)).toBe('REGISTERED');
    expect(await status(hanoi.requestId)).toBe('WAITING');

    await runner.tick(at(hanoi.workDate, '00:00:30', HANOI));
    expect(await status(hanoi.requestId)).toBe('REGISTERED');
  });

  it('US7-7 주 6일 공장 — 출고 작업일이 토요일인 대기 요청이 토요일 00:00 에 배포된다', async () => {
    const { requestId, workDate } = await waiting('P6', await line('P6', [['X', 100]]), 'X20', 1, 6);
    expect(new Date(`${workDate}T00:00:00Z`).getUTCDay()).toBe(6);
    await runner.tick(at(workDate, '00:00:30'));
    expect(await status(requestId)).toBe('REGISTERED');
  });

  it('US3-3 SC-002 두 인스턴스가 동시에 돌고 밀린 3일치가 있어도 요청마다 한 번만 배포', async () => {
    const stock = await line('P1', [['X', 1000]]);
    const made = [];
    for (const weekday of [1, 2, 3, 4, 5, 1]) made.push(await waiting('P1', { lineId: await fx.lineBeside(stock.lineId) }, 'X20', weekday));
    const ids = made.map((m) => m.requestId);
    // 출고 작업일을 사흘에 걸친 지난 날짜로 — 러너가 멈춰 있던 동안 밀린 것이다.
    const latest = made.map((m) => m.workDate).sort().at(-1) as string;
    for (const [index, id] of ids.entries()) {
      const day = new Date(new Date(`${latest}T00:00:00Z`).getTime() - (index % 3) * DAY_MS);
      await prisma.material_issue_request.update({ where: { material_issue_request_id: id }, data: { issue_work_date: day } });
    }
    const second = new MaterialIssueReleaseRunner(
      true, prisma, { acquire: async () => true, release: async () => undefined },
      app.get(MaterialIssueReleaser), app.get(NumberingService),
    );
    const third = new MaterialIssueReleaseRunner(
      true, prisma, new SyncLease(prisma, MATERIAL_ISSUE_RELEASE_LEASE), app.get(MaterialIssueReleaser), app.get(NumberingService),
    );
    const now = at(latest, '00:05:00');
    await Promise.all([runner.tick(now), second.tick(now), third.tick(now)]);

    for (const id of ids) {
      expect(await status(id)).toBe('REGISTERED');
      expect(await fx.pickings(id)).toHaveLength(1);
    }
  });

  it('다른 트랜잭션이 쥔 요청은 기다리지 않고 건너뛴다(SKIP LOCKED) — 그 건은 다음 회차에', async () => {
    const stock = await line('P1', [['X', 100]]);
    const held = await waiting('P1', stock, 'X20', 2);
    const other = await waiting('P1', stock, 'X20', 2);

    let unlock: () => void = () => undefined;
    let lockedSignal: () => void = () => undefined;
    const locked = new Promise<void>((resolve) => (lockedSignal = resolve));
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM logistics.material_issue_request WHERE material_issue_request_id = ${held.requestId} FOR UPDATE`;
        lockedSignal();
        await new Promise<void>((resolve) => (unlock = resolve));
      },
      { timeout: 30_000 },
    );
    await locked;

    await runner.tick(at(held.workDate, '00:00:30'));
    expect(await status(other.requestId)).toBe('REGISTERED');
    expect(await status(held.requestId)).toBe('WAITING');

    unlock();
    await holder;
    await runner.tick(at(held.workDate, '00:01:30'));
    expect(await status(held.requestId)).toBe('REGISTERED');
    expect(await fx.pickings(held.requestId)).toHaveLength(1);
  });

  it('US3-4 배포 때 재고가 모자라도 통째 지시서는 줄 없이 한 장 나오고 모자란 양은 부족으로 보인다', async () => {
    const stock = await line('P1', [['X', 100]]);
    const { requestId, workDate } = await waiting('P1', stock, 'X50', 3);
    const balance = await prisma.inventory_balance.findFirstOrThrow({ where: { warehouse_id: stock.warehouseId } });
    await prisma.inventory_balance.update({ where: { inventory_balance_id: balance.inventory_balance_id }, data: { on_hand_qty: 30 } });

    await runner.tick(at(workDate, '00:00:30'));
    expect(await status(requestId)).toBe('REGISTERED');
    const [picking] = await fx.pickings(requestId);
    expect(picking).toMatchObject({ whole_lot: true, status_code: 'REGISTERED', picking_line: [] });
    const shortages = await dynamicShortages(prisma, { plantId: fx.ids.p1, warehouseId: stock.warehouseId });
    expect(shortages.map((s) => s.shortageQty.toNumber())).toEqual([20]);
  });

  it('FR-022 한 건의 실패는 나머지를 막지 않고 원인을 남긴다 — 다음 회차 간격 뒤 다시 시도', async () => {
    const good = await line('P1', [['X', 100]]);
    const ok = await waiting('P1', good, 'X20', 4);
    // 생산창고는 공장 단위라 둘째 라인이 앞 창고를 생산창고에서 뺀다 — 이미 정한 요청의 출발 창고는 그대로다.
    const bad = await line('P1', [['X', 100]]);
    const broken = await waiting('P1', bad, 'X20', 4);
    await prisma.warehouse.update({ where: { warehouse_id: bad.warehouseId }, data: { is_active: false } });

    await runner.tick(at(ok.workDate, '00:00:30'));
    expect(await status(ok.requestId)).toBe('REGISTERED');
    const failed = await prisma.material_issue_request.findUniqueOrThrow({ where: { material_issue_request_id: broken.requestId } });
    expect(failed.status_code).toBe('WAITING');
    expect(failed.release_error_text).toContain('사용 중지');
    expect(failed.release_attempted_at).not.toBeNull();

    await prisma.warehouse.update({ where: { warehouse_id: bad.warehouseId }, data: { is_active: true } });
    await runner.tick(at(ok.workDate, '00:05:30'));
    expect(await status(broken.requestId)).toBe('WAITING');
    await runner.tick(at(ok.workDate, '00:11:00'));
    const recovered = await prisma.material_issue_request.findUniqueOrThrow({ where: { material_issue_request_id: broken.requestId } });
    expect(recovered).toMatchObject({ status_code: 'REGISTERED', release_error_text: null });
  });

  it('US3-6 00:00 배포는 알림센터 즉시 · Zalo 는 현장 07:00, 07:00 이후 배포는 Zalo 도 바로', async () => {
    const user = await prisma.app_user.create({
      data: { login_id: `${PREFIX}-ZALO`, user_name: 'Zalo 담당', status_code: 'EMPLOYED', phone_number: '84912345670' },
    });
    const setting = await prisma.handover_alert_setting.create({
      data: { plant_id: fx.ids.p1, alert_type_code: 'MATERIAL_PICKING_REQUESTED', is_enabled: true, zalo_enabled: true },
    });
    await prisma.handover_alert_recipient.create({ data: { handover_alert_setting_id: setting.handover_alert_setting_id, app_user_id: user.app_user_id } });
    const stock = await line('P1', [['X', 100]]);
    const zalo = async (requestId: bigint) => {
      const [picking] = await fx.pickings(requestId);
      const event = await prisma.notification_event.findFirstOrThrow({ where: { aggregate_type_code: 'PICKING_ORDER', aggregate_id: picking.picking_order_id } });
      return {
        notifications: await prisma.notification.count({ where: { notification_event_id: event.notification_event_id } }),
        deliveries: await prisma.zalo_delivery.findMany({ where: { notification_event_id: event.notification_event_id } }),
      };
    };

    const night = await waiting('P1', stock, 'X20', 5);
    await runner.tick(at(night.workDate, '00:00:30'));
    const first = await zalo(night.requestId);
    expect(first.notifications).toBe(1);
    expect(first.deliveries.map((d) => d.next_attempt_at.toISOString())).toEqual([at(night.workDate, '07:00:00').toISOString()]);

    // 같은 출고 작업일의 요청이 07:00 이후에 배포되면(밀린 처리) Zalo 를 미루지 않는다 — 대기 행 기본값(쓴 순간)이다.
    const late = await waiting('P1', { lineId: await fx.lineBeside(stock.lineId) }, 'X20', 5);
    const writtenBefore = Date.now();
    await runner.tick(at(late.workDate, '07:30:00'));
    const second = await zalo(late.requestId);
    expect(second.deliveries).toHaveLength(1);
    expect(second.deliveries[0].next_attempt_at.getTime()).toBeGreaterThanOrEqual(writtenBefore - 1000);
    expect(second.deliveries[0].next_attempt_at.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
  });

  it('켜지 않은 공장은 배포하지 않고, 켠 공장은 시작일 00:00 부터 배포한다', async () => {
    const off = await waiting('P3', await line('P3', [['X', 100]]), 'X20', 3);
    const later = await waiting('P4', await line('P4', [['X', 100]]), 'X20', 3);
    const nextDay = addDays(later.workDate, 1);
    await prisma.material_issue_release_setting.create({ data: { plant_id: fx.ids.p4, auto_enabled: true, auto_from: new Date(`${nextDay}T00:00:00Z`) } });

    await runner.tick(at(later.workDate, '00:00:30'));
    expect([await status(off.requestId), await status(later.requestId)]).toEqual(['WAITING', 'WAITING']);

    await runner.tick(at(nextDay, '00:00:30'));
    expect([await status(off.requestId), await status(later.requestId)]).toEqual(['WAITING', 'REGISTERED']);
  });

  describe('켜고 끄기 API', () => {
    const today = () => localDate(new Date(), HANOI);
    const read = async () => {
      const res = await request(app.getHttpServer()).get(SETTINGS).query({ plantId: String(fx.ids.p5) }).set('Cookie', fx.cookie).expect(200);
      expect(setting200(res.body)).toBe(true);
      return res.body;
    };
    const put = (body: object) =>
      request(app.getHttpServer()).put(`${SETTINGS}/plants/${fx.ids.p5}`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).send(body);
    /** 출고 작업일을 어제로 — 0시가 지나도록 꺼져 있던 공장의 밀린 요청이다. */
    const overdue = async (at: { lineId: bigint }) => {
      const made = await waiting('P5', at, 'X20', 2);
      await prisma.material_issue_request.update({
        where: { material_issue_request_id: made.requestId },
        data: { issue_work_date: new Date(`${addDays(today(), -1)}T00:00:00Z`) },
      });
      return made.requestId;
    };

    it('NOW — 오늘부터 켜고 밀린 대기 요청을 지금 배포한다(최근 실패 건도 다시) · 실패는 세고 남긴다 · 작업일 전 요청은 그대로', async () => {
      const good = await line('P5', [['X', 1000]]);
      const fresh = await overdue(good);
      const failedRecently = await overdue(good);
      await prisma.material_issue_request.update({
        where: { material_issue_request_id: failedRecently },
        data: { release_error_text: '앞 회차 실패', release_attempted_at: new Date() },
      });
      const notYet = (await waiting('P5', good, 'X20', 4)).requestId;
      // 둘째 라인이 생산 창고를 가져간 뒤 첫 창고를 사용 중지 — 그 창고에서 출발하는 요청은 배포에 실패한다.
      const bad = await line('P5', [['X', 100]]);
      const broken = await overdue(bad);
      await prisma.warehouse.update({ where: { warehouse_id: bad.warehouseId }, data: { is_active: false } });

      const before = await read();
      expect(before).toMatchObject({ autoEnabled: false, autoFrom: null, versionNo: 0, changedByName: null, overdueWaitingCount: 3 });

      const res = await put({ enabled: true, start: 'NOW', versionNo: 0 }).expect(200);

      expect(result200(res.body)).toBe(true);
      expect(res.body).toMatchObject({
        autoEnabled: true, autoFrom: today(), versionNo: 1, changedByName: '출고요청시험',
        release: { releasedCount: 2, failedCount: 1 }, overdueWaitingCount: 1,
      });
      expect([await status(fresh), await status(failedRecently), await status(broken), await status(notYet)]).toEqual(['REGISTERED', 'REGISTERED', 'WAITING', 'WAITING']);
      expect((await fx.pickings(fresh))[0].created_by).toBe(fx.ids.user);
      const failed = await prisma.material_issue_request.findUniqueOrThrow({ where: { material_issue_request_id: broken } });
      expect(failed.release_error_text).toContain('사용 중지');
      await prisma.warehouse.update({ where: { warehouse_id: bad.warehouseId }, data: { is_active: true } });
    });

    it('끄면 시작일이 지워지고, TOMORROW 는 내일부터 켜며 지금은 배포하지 않는다', async () => {
      const off = await put({ enabled: false, versionNo: (await read()).versionNo }).expect(200);
      expect(off.body).toMatchObject({ autoEnabled: false, autoFrom: null, release: null });
      const pending = await overdue(await line('P5', [['X', 100]]));

      const on = await put({ enabled: true, start: 'TOMORROW', versionNo: off.body.versionNo }).expect(200);

      expect(on.body).toMatchObject({ autoEnabled: true, autoFrom: addDays(today(), 1), release: null });
      await runner.tick(new Date());
      expect(await status(pending)).toBe('WAITING');
    });
  });
});
