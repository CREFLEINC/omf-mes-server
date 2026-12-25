/**
 * ERP 가 취소하거나 고친 ERP W/O(사용자 결정 2026-12-25) — 취소된 오더는 관리자가 「기존 작업지시 유지」로 정해야 확정·배포되고,
 * 배포한 W/O 의 수량은 변경 확인에서 바꾸지 못한다.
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

const PREFIX = `PCO${randomUUID().slice(0, 5)}`;
const HANOI = 'Asia/Ho_Chi_Minh';
const CANCELLED_MESSAGE =
  '취소된 ERP W/O 입니다. 그대로 생산하려면 「ERP W/O 변경 관리자 확인」 화면에서 「기존 작업지시 유지」를 고르세요.';

describe('취소·변경된 ERP W/O 의 확정과 배포 (e2e)', () => {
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
    const role = await prisma.role.findUniqueOrThrow({ where: { role_code: `${PREFIX}-R` } });
    await prisma.role_permission.createMany({
      data: ['W-02-01', 'W-02-02', 'W-02-06'].map((permission_code) => ({ role_id: role.role_id, permission_code })), skipDuplicates: true,
    });
    const a = await fx.warehouse(fx.ids.p1, 'S-A');
    for (const item of ['X', 'Y'] as const) await fx.stock(a, item, 1000);
    lineId = await fx.line('P1', 'S-L', await fx.department('S-D', [a.warehouseId]));
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  async function planned() {
    const planId = await fx.plan(fx.ids.p1, `K${++seq}`, fx.ids.unit);
    const { production_order_id: orderId } = await prisma.production_plan.findUniqueOrThrow({ where: { production_plan_id: planId } });
    const workOrderId = await fx.workOrder({ plantKey: 'P1', lineId, operation: 'XYZ', productionDate: today, planId });
    return { orderId, planId, workOrderId };
  }
  const post = (path: string, version: number, body: object) => request(app.getHttpServer()).post(`/api/planning/${path}`)
    .set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('If-Match', String(version)).send(body);
  /** ERP 받기가 오더를 고친 것과 같다 — 수신 시각을 새로 찍고 판을 올린다. */
  const erpSends = (orderId: bigint, data: { status_code?: string } = {}) => prisma.production_order.update({
    where: { production_order_id: orderId }, data: { ...data, last_change_received_at: new Date(), version_no: { increment: 1 } },
  });
  async function acknowledge(orderId: bigint, body: object) {
    const { version_no: version } = await prisma.production_order.findUniqueOrThrow({ where: { production_order_id: orderId } });
    return post(`production-orders/${orderId}:acknowledge`, version, body);
  }
  const workOrder = (workOrderId: bigint) => prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } });
  const refused = (response: request.Response) => {
    expect(response.status).toBe(400);
    expect(response.body.errors).toEqual([{ scope: 'screen', code: 'STATE_LOCKED', message: CANCELLED_MESSAGE }]);
  };

  it('취소된 ERP W/O 는 배포되지 않고, 「기존 작업지시 유지」로 정하면 배포된다', async () => {
    const { orderId, workOrderId } = await planned();
    await erpSends(orderId, { status_code: 'CANCELLED' });
    refused(await fx.release(workOrderId));
    expect((await workOrder(workOrderId)).status_code).toBe('PLANNED');

    // 「변경 반영」은 취소를 받아들인 것이다 — 그대로 막는다.
    expect((await acknowledge(orderId, { decisionCode: 'APPLY' })).status).toBe(200);
    refused(await fx.release(workOrderId));

    expect((await acknowledge(orderId, { decisionCode: 'PROCEED', reason: '이미 준비한 물량' })).status).toBe(200);
    await fx.release(workOrderId).expect(200);
  });

  it('유지로 정한 뒤 ERP 가 다시 보내면 다시 정해야 한다', async () => {
    const { orderId, workOrderId } = await planned();
    await erpSends(orderId, { status_code: 'CANCELLED' });
    expect((await acknowledge(orderId, { decisionCode: 'PROCEED', reason: '이미 준비한 물량' })).status).toBe(200);
    await erpSends(orderId);
    refused(await fx.release(workOrderId));
  });

  it('취소된 ERP W/O 의 작성중 계획은 확정되지 않는다 — 유지로 정하면 확정된다', async () => {
    const planId = await fx.plan(fx.ids.p1, `K${++seq}`, fx.ids.unit);
    await prisma.bom.update({ where: { bom_id: fx.ids.bom }, data: { is_default: true } });
    const { production_order_id: orderId } = await prisma.production_plan.update({ where: { production_plan_id: planId }, data: { status_code: 'DRAFT' } });
    await erpSends(orderId, { status_code: 'CANCELLED' });
    refused(await post(`production-plans/${planId}:confirm`, 1, {}));
    expect(await prisma.work_order.count({ where: { production_plan_id: planId } })).toBe(0);

    expect((await acknowledge(orderId, { decisionCode: 'PROCEED', reason: '이미 준비한 물량' })).status).toBe(200);
    const confirmed = await post(`production-plans/${planId}:confirm`, 1, {});
    expect([confirmed.status, confirmed.body.errors]).toEqual([200, undefined]);
  });

  it('재작업 W/O 는 ERP W/O 가 취소돼도 배포된다', async () => {
    const { orderId, workOrderId } = await planned();
    await prisma.work_order.update({ where: { work_order_id: workOrderId }, data: { work_order_type_code: 'REWORK' } });
    await erpSends(orderId, { status_code: 'CANCELLED' });
    await fx.release(workOrderId).expect(200);
  });

  it('배포한 W/O 의 수량은 변경 확인에서 바꾸지 못하고, 같은 수량으로 시각만 옮기는 것은 받는다', async () => {
    const { orderId, workOrderId } = await planned();
    await fx.release(workOrderId).expect(200);
    await erpSends(orderId);
    const { version_no: versionNo, order_qty: orderQty } = await workOrder(workOrderId);
    const adjust = (patch: object) => acknowledge(orderId, { decisionCode: 'APPLY', workOrderAdjustments: [{ workOrderId: Number(workOrderId), versionNo, ...patch }] });

    const changed = await adjust({ orderQty: 5 });
    expect(changed.status).toBe(400);
    expect(changed.body.errors).toEqual([{
      scope: 'field', field: 'workOrderAdjustments[0].orderQty', code: 'STATE_LOCKED', message: '배포한 작업지시는 수량을 바꿀 수 없습니다. 편성을 수정한 뒤 다시 배포하세요.',
    }]);
    expect(await workOrder(workOrderId)).toMatchObject({ version_no: versionNo, order_qty: orderQty });

    const end = `${today}T09:00:00.000Z`;
    expect((await adjust({ orderQty: Number(orderQty), plannedEndAt: end })).status).toBe(200);
    expect((await workOrder(workOrderId)).planned_end_at?.toISOString()).toBe(end);
  });
});
