/**
 * 생산일이 바뀌면 아직 집지 않은 자재 요청의 도착 기한과 긴급을 다시 정한다(사용자 결정 2026-12-26) — 계획 밀기와 ERP W/O 변경 반영.
 * 날짜는 30일 넘게 뒤의 월요일(M)부터다. W/O 의 배포 시각은 표에 바로 적는다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { DocumentStateService } from '../src/core/document-state';
import { addDays } from '../src/core/calendar/working-day';
import { ReplenishmentCreator } from '../src/core/material-issue/replenishment-create';
import { PickingHandoverNotifier } from '../src/core/picking';
import { AcknowledgeService } from '../src/planning/production-order/acknowledge.service';
import { zonedToUtc } from '../src/planning/production-plan/plan-window';
import { PrismaService } from '../src/prisma/prisma.service';
import { Place, ReplenishmentFixture } from './support/replenishment-fixture';

const PREFIX = `RDR${randomUUID().slice(0, 6)}`;
const HANOI = 'Asia/Ho_Chi_Minh';

describe('생산일이 바뀐 자재 요청의 도착 기한 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: ReplenishmentFixture;
  let plantId: bigint;
  let prod: Place;
  let mat: Place;
  let shiftId: bigint;
  let mon: string;
  let seq = 0;
  const day = (offset: number) => addDays(mon, offset);
  const at = (date: string, time: string) => zonedToUtc(date, time, HANOI);

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new ReplenishmentFixture(app, prisma, PREFIX);
    await fx.setup();
    plantId = await fx.plant('A', HANOI);
    prod = await fx.warehouse(plantId, 'A-PROD');
    mat = await fx.warehouse(plantId, 'A-MAT', 'MATERIAL');
    await fx.department('A-D', [prod.warehouseId]);
    await fx.stock(mat, 'X', 1_000);
    const role = await prisma.role.findUniqueOrThrow({ where: { role_code: `${PREFIX}-R` } });
    await prisma.role_permission.create({ data: { role_id: role.role_id, permission_code: 'W-02-02' } });
    await prisma.operation_policy.create({ data: { policy_code: 'WEEKLY_WORKING_DAYS', plant_id: plantId, value_numeric: 5, effective_from: new Date('2026-01-01') } });
    const time = (hhmm: string) => new Date(`1970-01-01T${hhmm}:00.000Z`);
    shiftId = (await prisma.shift.create({ data: { plant_id: plantId, shift_code: `${PREFIX}-D`, shift_name: '주간', start_time: time('08:00'), end_time: time('20:00') } })).shift_id;
    mon = fx.nextWeekday('A', 1, 30);
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  /** 배포한 W/O 와 그 계획 — 08:00 시작. 라인을 따로 만들어 다른 계획이 함께 밀리지 않는다. */
  async function workOrder(date: string, releasedAt: Date) {
    const key = `${PREFIX}-${++seq}`;
    const lineId = await fx.line('A', `L${seq}`, null);
    const order = await prisma.production_order.create({ data: {
      production_order_no: `${key}-PO`, business_unit_id: fx.ids.unit, plant_id: plantId, item_id: fx.ids.fg, order_qty: 100, uom_id: fx.ids.uom,
      status_code: 'RECEIVED', last_change_received_at: new Date(),
    } });
    const plan = await prisma.production_plan.create({ data: {
      production_order_id: order.production_order_id, plan_no: `${key}-PP`, plan_date: new Date(`${date}T00:00:00.000Z`), planned_qty: 100,
      uom_id: fx.ids.uom, bom_id: fx.ids.bom, routing_id: fx.ids.routing, status_code: 'CONFIRMED', planned_line_id: lineId, planned_shift_id: shiftId,
    } });
    const id = await fx.workOrder({ plantKey: 'A', lineId, operation: 'XYZ', productionDate: date, planId: plan.production_plan_id });
    await prisma.work_order.update({ where: { work_order_id: id }, data: {
      status_code: 'RELEASED', released_at: releasedAt, planned_start_at: at(date, '08:00:00'), planned_end_at: at(date, '20:00:00'),
    } });
    return { id, planId: plan.production_plan_id, orderId: order.production_order_id };
  }

  /** 그 W/O 들의 자재를 묶은 보충 요청 — `head` 면 추적 W/O 배포처럼 요청 머리에 W/O 하나를 적는다. */
  async function requestOf(workOrderIds: bigint[], now: Date, head = false) {
    const no = `${PREFIX}-R${++seq}`;
    const creator = new ReplenishmentCreator(app.get(DocumentStateService), app.get(PickingHandoverNotifier));
    const made = await prisma.$transaction((tx) => creator.write(tx, {
      productionWarehouseId: prod.warehouseId, destinationLocationId: prod.locationId, issueWorkDate: day(0), origin: 'AUTO', actorId: null, now,
      ...(head ? { demandWorkOrderId: workOrderIds[0] } : {}),
      lines: [{ itemId: fx.items.X, uomId: fx.ids.uom, requestedQty: new Prisma.Decimal(10), sourceWarehouseId: mat.warehouseId, ...(head ? {} : { demandWorkOrderIds: workOrderIds }) }],
    }, { requestNos: [no], pickingNos: [`${no}-P`] }));
    return made.requests[0].requestId;
  }
  const rowOf = (id: bigint) => prisma.material_issue_request.findUniqueOrThrow({
    where: { material_issue_request_id: id }, select: { required_at: true, is_urgent: true, version_no: true },
  });

  /** 계획을 근무일 5일(월 → 다음 월) 민다. */
  async function postponeWeek(planId: bigint) {
    const http = (action: string) => request(app.getHttpServer()).post(`/api/planning/production-plans/${planId}:${action}`).set('Cookie', fx.cookie);
    const { body } = await http('preview-postpone').send({ workingDays: 5 }).expect(200);
    const plans = body.plans.map((row: { productionPlanId: number; versionNo: number }) => ({ productionPlanId: row.productionPlanId, versionNo: row.versionNo }));
    await http('postpone').set('Idempotency-Key', randomUUID()).send({ workingDays: 5, reason: '금형 고장', plans }).expect(200);
  }

  it('계획을 밀면 늦게 배포한 W/O 의 요청이 새 생산일 2근무일 전 0시로 바뀌고 긴급이 풀린다 — 집기 시작한 요청은 그대로다', async () => {
    const late = await workOrder(day(0), at(day(-3), '09:00:00'));
    const open = await requestOf([late.id], at(day(-3), '09:00:00'), true);
    const picked = await requestOf([late.id], at(day(-3), '09:00:00'), true);
    await fx.pick(picked, 3);
    const before = { required_at: at(day(0), '08:00:00'), is_urgent: true };
    expect(await rowOf(open)).toMatchObject(before);
    const { version_no: version } = await rowOf(open);

    await postponeWeek(late.planId);

    expect(await rowOf(open)).toEqual({ required_at: at(day(3), '00:00:00'), is_urgent: false, version_no: version + 1 });
    expect(await rowOf(picked)).toMatchObject(before);
  });

  it('묶은 요청은 옮기지 않은 W/O 까지 다시 견줘 가장 이른 기한을 쓴다 — 끝난 W/O 는 뺀다', async () => {
    const moved = await workOrder(day(0), at(day(-3), '09:00:00'));
    const kept = await workOrder(day(2), at(day(-10), '09:00:00'));
    const ended = await workOrder(day(-3), at(day(-10), '09:00:00'));
    const merged = await requestOf([moved.id, kept.id, ended.id], at(day(-3), '10:00:00'));
    expect(await rowOf(merged)).toMatchObject({ required_at: at(day(-5), '00:00:00'), is_urgent: true });
    await prisma.work_order.update({ where: { work_order_id: ended.id }, data: { status_code: 'CANCELLED' } });

    await postponeWeek(moved.planId);

    expect(await rowOf(merged)).toMatchObject({ required_at: at(day(0), '00:00:00'), is_urgent: false });
  });

  it('ERP W/O 변경을 반영해 계획 시작을 옮겨도 다시 정한다 — 종료만 옮기면 그대로다', async () => {
    const work = await workOrder(day(0), at(day(-3), '09:00:00'));
    const requestId = await requestOf([work.id], at(day(-3), '09:00:00'), true);
    const adjust = async (patch: { plannedStartAt?: string; plannedEndAt?: string }) => {
      const { version_no: versionNo } = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: work.id } });
      await app.get(AcknowledgeService).acknowledge(
        Number(work.orderId), 1, { decisionCode: 'APPLY', workOrderAdjustments: [{ workOrderId: Number(work.id), versionNo, ...patch }] }, Number(fx.ids.user),
      );
    };
    const before = await rowOf(requestId);
    await adjust({ plannedEndAt: at(day(7), '20:00:00').toISOString() });
    expect(await rowOf(requestId)).toEqual(before);

    await adjust({ plannedStartAt: at(day(7), '08:00:00').toISOString() });

    expect(await rowOf(requestId)).toMatchObject({ required_at: at(day(3), '00:00:00'), is_urgent: false });
  });
});
