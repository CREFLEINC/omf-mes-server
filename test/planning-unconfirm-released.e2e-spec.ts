/**
 * 편성 수정(`:unconfirm-plans`)이 배포된 W/O 도 투입 전이면 취소한다(사용자 결정 2026-12-16).
 * 배포된 W/O 는 W/O 취소와 같이 정리된다 — 출고 요청 · 피킹 · 미리 발행한 LOT. 작업 시작 뒤와 투입 뒤는 막는다.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { SESSION_COOKIE } from '../src/auth/session-cookie';
import { localDate } from '../src/planning/production-plan/plan-window';
import { PrismaService } from '../src/prisma/prisma.service';
import { MaterialIssueFixture } from './support/material-issue-fixture';
import { preIssueLots } from './support/pre-issued-lots';

const PREFIX = `URL${randomUUID().slice(0, 6)}`;
const HANOI = 'Asia/Ho_Chi_Minh';
const ORDERS = '/api/planning/production-orders';

describe('배포 뒤 편성 수정 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: MaterialIssueFixture;
  let today: string;
  let lineId: bigint;
  let seq = 0;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new MaterialIssueFixture(app, prisma, PREFIX);
    await fx.setup();
    fx.ids.p1 = await fx.plant('P1', HANOI);
    today = localDate(new Date(), HANOI);
    // 편성 수정(W-02-02)과 ERP W/O 상세(W-02-01).
    const role = await prisma.role.findUniqueOrThrow({ where: { role_code: `${PREFIX}-R` } });
    await prisma.role_permission.createMany({ data: ['W-02-01', 'W-02-02', 'P-02-04'].map((permission_code) => ({ role_id: role.role_id, permission_code })) });
    const a = await fx.warehouse(fx.ids.p1, 'S-A');
    for (const item of ['X', 'Y'] as const) await fx.stock(a, item, 1000);
    lineId = await fx.line('P1', 'S-L', await fx.department('S-D', [a.warehouseId]));
  });

  afterAll(async () => {
    await app.close();
  });

  /** 확정 계획 하나 · 배포한 W/O 하나(출고 요청과 미리 발행한 LOT 이 생긴다). */
  async function releasedOrder() {
    const planId = await fx.plan(fx.ids.p1, `K${++seq}`, fx.ids.unit);
    const { production_order_id: orderId } = await prisma.production_plan.findUniqueOrThrow({ where: { production_plan_id: planId } });
    const workOrderId = await fx.workOrder({ plantKey: 'P1', lineId, operation: 'XYZ', productionDate: today, planId });
    await fx.release(workOrderId).expect(200);
    await preIssueLots(app, workOrderId);
    return { orderId, planId, workOrderId };
  }
  const unconfirm = (orderId: bigint) =>
    request(app.getHttpServer()).post(`${ORDERS}/${orderId}:unconfirm-plans`)
      .set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).send({ reason: '편성 수정' });
  const detail = async (orderId: bigint, cookie = fx.cookie) =>
    (await request(app.getHttpServer()).get(`${ORDERS}/${orderId}`).set('Cookie', cookie).expect(200)).body as {
      canUnconfirmPlans: boolean; unconfirmPlansBlock: { code: string; message: string } | null;
    };
  const canUnconfirm = async (orderId: bigint) => (await detail(orderId)).canUnconfirmPlans;
  const workOrder = (workOrderId: bigint) => prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } });
  /** POP 자재 투입 한 건 — 취소하지 않은 원 투입. */
  async function input(workOrderId: bigint) {
    const lot = await prisma.lot.create({ data: {
      lot_no: `${PREFIX}-L${++seq}`, item_id: fx.items.X, lot_type_code: 'MATERIAL', plant_id: fx.ids.p1, initial_qty: 10, uom_id: fx.ids.uom,
      source_type_code: 'GOODS_RECEIPT', source_id: 0, status_code: 'NORMAL', lifecycle_status_code: 'ACTIVE',
    } });
    return prisma.material_consumption.create({ data: {
      consumption_no: `${PREFIX}-C${seq}`, work_order_id: workOrderId, item_id: fx.items.X, lot_id: lot.lot_id, consumption_type_code: 'NORMAL',
      input_qty: 1, uom_id: fx.ids.uom, occurred_at: new Date(), status_code: 'RECORDED', idempotency_key: `${PREFIX}-K${seq}`, created_by: fx.ids.user,
    } });
  }

  it('배포된 W/O 가 투입 없이 있으면 편성 수정이 되고, W/O 는 취소되고 계획은 작성중이 된다', async () => {
    const { orderId, planId, workOrderId } = await releasedOrder();

    expect((await unconfirm(orderId).expect(200)).body).toEqual({ planCount: 1, workOrderCount: 1 });

    expect(await workOrder(workOrderId)).toMatchObject({ status_code: 'CANCELLED', cancellation_reason_code: 'PLAN_CHANGE' });
    expect(await prisma.production_plan.findUniqueOrThrow({ where: { production_plan_id: planId } })).toMatchObject({ status_code: 'DRAFT', confirmed_at: null });
  });

  it('배포된 W/O 의 출고 요청은 취소되고, 미리 발행한 LOT 은 폐번된다', async () => {
    const { orderId, workOrderId } = await releasedOrder();
    const [before] = await fx.requests(workOrderId);
    expect(before.status_code).toBe('REGISTERED');
    const slots = await prisma.lot.findMany({ where: { source_type_code: 'WORK_ORDER', source_id: workOrderId } });
    expect(slots.length).toBeGreaterThan(0);

    await unconfirm(orderId).expect(200);

    const [after] = await fx.requests(workOrderId);
    expect(after.status_code).toBe('CANCELLED');
    expect((await fx.pickings(after.material_issue_request_id)).map((order) => order.status_code)).toEqual(['CANCELLED']);
    const voided = await prisma.lot.findMany({ where: { source_type_code: 'WORK_ORDER', source_id: workOrderId } });
    expect(voided.map((lot) => lot.lifecycle_status_code)).toEqual(slots.map(() => 'VOIDED'));
  });

  it('배포된 W/O 에 자재 투입이 있으면 400 이고 아무것도 바뀌지 않는다', async () => {
    const { orderId, planId, workOrderId } = await releasedOrder();
    await input(workOrderId);

    const { body } = await unconfirm(orderId).expect(400);

    expect(body.errors[0]).toMatchObject({ code: 'INVALID', message: '투입한 자재가 있어 편성을 수정할 수 없습니다. 투입을 먼저 취소하세요.' });
    expect((await workOrder(workOrderId)).status_code).toBe('RELEASED');
    expect((await prisma.production_plan.findUniqueOrThrow({ where: { production_plan_id: planId } })).status_code).toBe('CONFIRMED');
  });

  it('배포된 W/O 에 퍼지가 있으면 편성 수정 까닭이 MATERIAL_PURGE 이고 400 이다 — 퍼지를 취소하면 된다(결함 10)', async () => {
    const { orderId, workOrderId } = await releasedOrder();
    const consumption = await input(workOrderId);
    await prisma.material_consumption.update({ where: { material_consumption_id: consumption.material_consumption_id }, data: { status_code: 'CANCELLED' } });
    const worker = await prisma.worker.create({ data: {
      worker_no: `${PREFIX}-PW${++seq}`, worker_name: '퍼지', business_unit_id: fx.ids.unit, plant_id: fx.ids.p1, status_code: 'EMPLOYED',
    } });
    const purge = await prisma.material_purge.create({ data: {
      work_order_id: workOrderId, lot_id: consumption.lot_id, item_id: fx.items.X, purge_qty: 1, uom_id: fx.ids.uom, reason_code: 'COLOR_CHANGE',
      worker_id: worker.worker_id, occurred_at: new Date(), idempotency_key: `${PREFIX}-P${seq}`,
    } });

    const block = (await detail(orderId)).unconfirmPlansBlock;
    expect(block).toEqual({ code: 'MATERIAL_PURGE', message: '퍼지 기록이 있어 편성을 수정할 수 없습니다. 퍼지를 먼저 취소하세요.' });
    expect((await unconfirm(orderId).expect(400)).body.errors[0]).toMatchObject({ code: 'INVALID', message: block?.message });
    expect((await workOrder(workOrderId)).status_code).toBe('RELEASED');

    await prisma.material_purge.update({ where: { material_purge_id: purge.material_purge_id }, data: { cancelled_at: new Date() } });
    await unconfirm(orderId).expect(200);
    expect((await workOrder(workOrderId)).status_code).toBe('CANCELLED');
  });

  it('투입을 취소한 뒤에는 편성 수정이 된다', async () => {
    const { orderId, workOrderId } = await releasedOrder();
    const consumption = await input(workOrderId);
    await prisma.material_consumption.update({ where: { material_consumption_id: consumption.material_consumption_id }, data: { status_code: 'CANCELLED' } });

    await unconfirm(orderId).expect(200);

    expect((await workOrder(workOrderId)).status_code).toBe('CANCELLED');
  });

  it('작업을 시작한 W/O 가 있으면 400', async () => {
    const { orderId, workOrderId } = await releasedOrder();
    await prisma.work_order.update({ where: { work_order_id: workOrderId }, data: { status_code: 'IN_PROGRESS' } });

    const { body } = await unconfirm(orderId).expect(400);

    expect(body.errors[0].message).toBe('작업을 시작한 작업지시가 있어 편성을 수정할 수 없습니다. 작업 시작을 먼저 취소하세요.');
  });

  it('오더 상세의 canUnconfirmPlans 는 배포 뒤 투입이 없으면 true, 투입이 있으면 false 다', async () => {
    const { orderId, workOrderId } = await releasedOrder();
    expect(await canUnconfirm(orderId)).toBe(true);

    await input(workOrderId);

    expect(await canUnconfirm(orderId)).toBe(false);
  });

  it('상세의 unconfirmPlansBlock 은 편성 수정이 낼 400 과 같은 까닭이다', async () => {
    const { orderId, workOrderId } = await releasedOrder();
    expect(await detail(orderId)).toMatchObject({ canUnconfirmPlans: true, unconfirmPlansBlock: null });

    const consumption = await input(workOrderId);
    const withInput = await detail(orderId);
    expect(withInput.unconfirmPlansBlock?.code).toBe('MATERIAL_INPUT');
    expect((await unconfirm(orderId).expect(400)).body.errors[0].message).toBe(withInput.unconfirmPlansBlock?.message);

    await prisma.material_consumption.update({ where: { material_consumption_id: consumption.material_consumption_id }, data: { status_code: 'CANCELLED' } });
    await prisma.work_order.update({ where: { work_order_id: workOrderId }, data: { status_code: 'IN_PROGRESS' } });
    const started = await detail(orderId);
    expect(started).toMatchObject({ canUnconfirmPlans: false, unconfirmPlansBlock: { code: 'WORK_STARTED' } });
    expect((await unconfirm(orderId).expect(400)).body.errors[0].message).toBe(started.unconfirmPlansBlock?.message);
  });

  it('확정 계획이 없으면 NO_CONFIRMED_PLAN 이다', async () => {
    const { orderId } = await releasedOrder();
    await unconfirm(orderId).expect(200);

    const after = await detail(orderId);

    expect(after).toMatchObject({ canUnconfirmPlans: false, unconfirmPlansBlock: { code: 'NO_CONFIRMED_PLAN' } });
    expect((await unconfirm(orderId).expect(400)).body.errors[0].message).toBe(after.unconfirmPlansBlock?.message);
  });

  it('편성 수정 권한이 없으면 PERMISSION_DENIED 다', async () => {
    const { orderId } = await releasedOrder();
    // ERP W/O 상세(W-02-01)만 있는 사용자.
    const user = await prisma.app_user.create({ data: { login_id: `${PREFIX}-V`, user_name: '상세만', status_code: 'EMPLOYED' } });
    const role = await prisma.role.create({ data: { role_code: `${PREFIX}-RV`, role_name: '상세만' } });
    await prisma.role_permission.create({ data: { role_id: role.role_id, permission_code: 'W-02-01' } });
    await prisma.user_role.create({ data: { app_user_id: user.app_user_id, role_id: role.role_id } });
    const viewer = `${SESSION_COOKIE}=${app.get(JwtService).sign({ sub: Number(user.app_user_id), typ: 'session' })}`;

    expect(await detail(orderId, viewer)).toMatchObject({
      canUnconfirmPlans: false, unconfirmPlansBlock: { code: 'PERMISSION_DENIED', message: '편성 수정 권한이 없습니다.' },
    });
  });

  it('작업 시작 없이 올린 실적이 있으면 RESULT_RECORDED 이고 편성 수정도 같은 문장으로 400 이다', async () => {
    const { orderId, workOrderId } = await releasedOrder();
    await fx.result(workOrderId, 10);

    const after = await detail(orderId);

    expect(after).toMatchObject({ canUnconfirmPlans: false, unconfirmPlansBlock: { code: 'RESULT_RECORDED' } });
    expect((await unconfirm(orderId).expect(400)).body.errors[0].message).toBe(after.unconfirmPlansBlock?.message);
    expect((await workOrder(workOrderId)).status_code).toBe('IN_PROGRESS');
  });

  it('작업 시작 없이 올린 실적을 모두 취소한 W/O 도 편성 수정이 취소한다 — 출고 요청과 LOT 도 함께 정리돼 다시 확정해도 W/O 가 두 벌이 되지 않는다', async () => {
    const { orderId, planId, workOrderId } = await releasedOrder();
    const resultId = await fx.result(workOrderId, 1);
    const worker = await prisma.worker.findFirstOrThrow({ where: { plant_id: fx.ids.p1 } });
    await request(app.getHttpServer()).post(`/api/production/production-results/${resultId}:cancel`)
      .set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('X-Worker-No', worker.worker_no).send({ reasonCode: 'MISENTRY' }).expect(201);
    expect((await workOrder(workOrderId)).status_code).toBe('IN_PROGRESS');

    expect((await unconfirm(orderId).expect(200)).body).toEqual({ planCount: 1, workOrderCount: 1 });

    expect(await workOrder(workOrderId)).toMatchObject({ status_code: 'CANCELLED', cancellation_reason_code: 'PLAN_CHANGE' });
    expect((await prisma.production_plan.findUniqueOrThrow({ where: { production_plan_id: planId } })).status_code).toBe('DRAFT');
    expect((await fx.requests(workOrderId)).map((row) => row.status_code)).toEqual(['CANCELLED']);
    const lots = await prisma.lot.findMany({ where: { source_type_code: 'WORK_ORDER', source_id: workOrderId } });
    expect(new Set(lots.map((lot) => lot.lifecycle_status_code))).toEqual(new Set(['VOIDED']));
  });

  it('한 계획의 W/O 가운데 하나를 이미 취소했어도 편성 수정이 된다 — 남은 W/O 만 취소한다', async () => {
    const { orderId, planId, workOrderId } = await releasedOrder();
    const other = await fx.workOrder({ plantKey: 'P1', lineId, operation: 'XYZ', productionDate: today, planId });
    await prisma.work_order.update({ where: { work_order_id: other }, data: { status_code: 'CANCELLED', cancellation_reason_code: 'MISTAKE' } });

    expect((await unconfirm(orderId).expect(200)).body).toEqual({ planCount: 1, workOrderCount: 1 });

    expect((await workOrder(workOrderId)).cancellation_reason_code).toBe('PLAN_CHANGE');
    expect((await workOrder(other)).cancellation_reason_code).toBe('MISTAKE');
  });

  it('W/O 를 모두 취소한 확정 계획은 «취소된 계획»이라 NO_CONFIRMED_PLAN 이고 작성중으로 돌아가지 않는다', async () => {
    const { orderId, planId, workOrderId } = await releasedOrder();
    await request(app.getHttpServer()).post(`/api/production/work-orders/${workOrderId}:cancel`)
      .set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('If-Match', String((await workOrder(workOrderId)).version_no))
      .send({ reasonCode: 'PLAN_CHANGE' }).expect(200);

    const after = await detail(orderId);

    expect(after).toMatchObject({ canUnconfirmPlans: false, unconfirmPlansBlock: { code: 'NO_CONFIRMED_PLAN' } });
    expect((await unconfirm(orderId).expect(400)).body.errors[0].message).toBe(after.unconfirmPlansBlock?.message);
    expect((await prisma.production_plan.findUniqueOrThrow({ where: { production_plan_id: planId } })).status_code).toBe('CONFIRMED');
  });
});
