/**
 * 관리웹 W/O 취소(`:cancel`)는 작업 시작 뒤·투입 뒤를 막는다(사용자 결정 2026-12-17) — 편성 수정과 같은 기준이다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { localDate } from '../src/planning/production-plan/plan-window';
import { PrismaService } from '../src/prisma/prisma.service';
import { MaterialIssueFixture } from './support/material-issue-fixture';

const PREFIX = `WCG${randomUUID().slice(0, 6)}`;
const HANOI = 'Asia/Ho_Chi_Minh';

describe('W/O 취소 막힘 (e2e)', () => {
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
    const a = await fx.warehouse(fx.ids.p1, 'S-A');
    for (const item of ['X', 'Y'] as const) await fx.stock(a, item, 1000);
    lineId = await fx.line('P1', 'S-L', await fx.department('S-D', [a.warehouseId]));
  });

  afterAll(async () => {
    await app.close();
  });

  async function releasedWorkOrder(): Promise<bigint> {
    const planId = await fx.plan(fx.ids.p1, `K${++seq}`, fx.ids.unit);
    const workOrderId = await fx.workOrder({ plantKey: 'P1', lineId, operation: 'XYZ', productionDate: today, planId });
    await fx.release(workOrderId).expect(200);
    return workOrderId;
  }
  const workOrder = (workOrderId: bigint) => prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } });
  const cancel = async (workOrderId: bigint, status: number) =>
    request(app.getHttpServer()).post(`/api/production/work-orders/${workOrderId}:cancel`)
      .set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('If-Match', String((await workOrder(workOrderId)).version_no))
      .send({ reasonCode: 'PLAN_CHANGE' }).expect(status);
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

  it.each(['IN_PROGRESS', 'SUSPENDED'])('%s W/O 는 400 STATE_LOCKED 이고 그대로 남는다', async (status) => {
    const workOrderId = await releasedWorkOrder();
    await prisma.work_order.update({ where: { work_order_id: workOrderId }, data: { status_code: status } });

    const { body } = await cancel(workOrderId, 400);

    expect(body.errors[0]).toMatchObject({
      scope: 'screen', code: 'STATE_LOCKED', message: '작업을 시작한 작업지시는 취소할 수 없습니다. 작업 시작을 취소하거나 마감하세요.',
    });
    expect((await workOrder(workOrderId)).status_code).toBe(status);
  });

  it('배포된 W/O 에 투입이 있으면 400 STATE_LOCKED 이고 출고 요청·LOT 도 그대로다', async () => {
    const workOrderId = await releasedWorkOrder();
    await input(workOrderId);
    const requests = (await fx.requests(workOrderId)).map((row) => row.status_code);

    const { body } = await cancel(workOrderId, 400);

    expect(body.errors[0]).toMatchObject({
      scope: 'screen', code: 'STATE_LOCKED', message: '투입한 자재가 있어 작업지시를 취소할 수 없습니다. 투입을 먼저 취소하세요.',
    });
    expect((await workOrder(workOrderId)).status_code).toBe('RELEASED');
    expect((await fx.requests(workOrderId)).map((row) => row.status_code)).toEqual(requests);
    const slots = await prisma.lot.findMany({ where: { source_type_code: 'WORK_ORDER', source_id: workOrderId } });
    expect(slots.some((lot) => lot.lifecycle_status_code === 'VOIDED')).toBe(false);
  });

  it('투입을 취소한 배포 W/O 는 취소된다', async () => {
    const workOrderId = await releasedWorkOrder();
    const consumption = await input(workOrderId);
    await prisma.material_consumption.update({ where: { material_consumption_id: consumption.material_consumption_id }, data: { status_code: 'CANCELLED' } });

    await cancel(workOrderId, 200);

    expect(await workOrder(workOrderId)).toMatchObject({ status_code: 'CANCELLED', cancellation_reason_code: 'PLAN_CHANGE' });
  });

  it('작업 시작 없이 수동 실적만 올린 W/O 는 400 STATE_LOCKED 이고 그대로 남는다', async () => {
    const workOrderId = await releasedWorkOrder();
    await fx.result(workOrderId, 120);

    const { body } = await cancel(workOrderId, 400);

    expect(body.errors[0]).toMatchObject({
      scope: 'screen', code: 'STATE_LOCKED', message: '실적이 있어 작업지시를 취소할 수 없습니다. 마감으로 끝내세요.',
    });
    expect((await workOrder(workOrderId)).status_code).toBe('IN_PROGRESS');
  });

  it('작업을 시작해 실적을 올린 W/O 는 «작업을 시작한» 문구로 막는다', async () => {
    const workOrderId = await releasedWorkOrder();
    await fx.result(workOrderId, 120);
    const terminal = await prisma.terminal.create({ data: {
      terminal_code: `${PREFIX}-T${++seq}`, terminal_type_code: 'POP', plant_id: fx.ids.p1, status_code: 'RUNNING',
    } });
    await prisma.work_session.create({ data: {
      work_order_id: workOrderId, session_no: 1, terminal_id: terminal.terminal_id, started_at: new Date(), ended_at: new Date(), status_code: 'ENDED', idempotency_key: `${PREFIX}-WS${seq}`,
    } });

    const { body } = await cancel(workOrderId, 400);

    expect(body.errors[0].message).toBe('작업을 시작한 작업지시는 취소할 수 없습니다. 작업 시작을 취소하거나 마감하세요.');
  });
});
