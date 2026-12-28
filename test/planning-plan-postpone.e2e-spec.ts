/**
 * 계획 밀기 — 미리 보기 `POST /planning/production-plans/{id}:preview-postpone` · 밀기 `…:postpone`(사용자 결정 2026-12-17).
 * 같은 라인의 뒤 계획을 근무일로 밀고, 시작한 계획은 제자리에 두며, 막히는 까닭을 낸다. 밀기는 미리 본 계획·판이 같을 때만 저장한다.
 * 날짜는 공장 오늘에서 30일 넘게 뒤의 월요일(M)부터 — 근무일 정책은 오늘 일주일 전부터 주 5일, 그 주 수요일은 캘린더 휴일, 목요일 뒤로는 정책이 없다(판정 불가).
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { addDays } from '../src/core/calendar/working-day';
import { issueWorkDate, workDateAfter } from '../src/core/calendar/issue-work-date';
import { localDate, zonedToUtc } from '../src/planning/production-plan/plan-window';
import { PrismaService } from '../src/prisma/prisma.service';
import { MaterialIssueFixture } from './support/material-issue-fixture';

const PREFIX = `PPP${randomUUID().slice(0, 6)}`;
const HANOI = 'Asia/Ho_Chi_Minh';
const PLANS = '/api/planning/production-plans';

describe('계획 밀기 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: MaterialIssueFixture;
  let plantId: bigint;
  let line: bigint;
  let otherLine: bigint;
  let mold: bigint;
  const shift: Record<'DAY' | 'NIGHT', bigint> = { DAY: 0n, NIGHT: 0n };
  let mon: string;
  const day = (offset: number) => addDays(mon, offset);
  let seq = 0;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new MaterialIssueFixture(app, prisma, PREFIX);
    await fx.setup();
    plantId = await fx.plant('P1', HANOI);
    const role = await prisma.role.findUniqueOrThrow({ where: { role_code: `${PREFIX}-R` } });
    await prisma.role_permission.create({ data: { role_id: role.role_id, permission_code: 'W-02-02' } });
    line = await fx.line('P1', 'L', null);
    otherLine = await fx.line('P1', 'L2', null);
    mon = fx.nextWeekday('P1', 1, 30);
    const time = (hhmm: string) => new Date(`1970-01-01T${hhmm}:00.000Z`);
    shift.DAY = (await prisma.shift.create({ data: { plant_id: plantId, shift_code: `${PREFIX}-D`, shift_name: '주간', start_time: time('08:00'), end_time: time('20:00') } })).shift_id;
    shift.NIGHT = (await prisma.shift.create({ data: {
      plant_id: plantId, shift_code: `${PREFIX}-N`, shift_name: '야간', start_time: time('20:00'), end_time: time('08:00'), crosses_midnight: true,
    } })).shift_id;
    await prisma.operation_policy.create({
      data: { policy_code: 'WEEKLY_WORKING_DAYS', plant_id: plantId, value_numeric: 5, effective_from: new Date(`${addDays(localDate(new Date(), HANOI), -7)}T00:00:00.000Z`), effective_to: new Date(`${day(3)}T00:00:00.000Z`) },
    });
    const calendar = await prisma.work_calendar.create({ data: { calendar_code: `${PREFIX}-CAL`, calendar_name: '공장', is_active: true } });
    await prisma.work_calendar_application.create({ data: { work_calendar_id: calendar.work_calendar_id, target_type_code: 'PLANT', target_id: plantId, effective_from: new Date('2026-01-01') } });
    await prisma.work_calendar_day.create({ data: { work_calendar_id: calendar.work_calendar_id, calendar_date: new Date(`${day(2)}T00:00:00.000Z`), day_type_code: 'HOLIDAY' } });
    mold = (await prisma.mold.create({ data: { plant_id: plantId, mold_code: `${PREFIX}-M`, mold_name: '금형', status_code: 'IN_SERVICE', tool_type_code: 'MOLD' } })).mold_id;
  });

  afterAll(async () => {
    await app.close();
  });

  async function plan(date: string, shiftKey: 'DAY' | 'NIGHT', status = 'CONFIRMED', lineId = line, lineSequenceNo: number | null = null) {
    const key = `${PREFIX}-${++seq}`;
    const order = await prisma.production_order.create({ data: {
      production_order_no: `${key}-PO`, business_unit_id: fx.ids.unit, plant_id: plantId, item_id: fx.ids.fg, order_qty: 100, uom_id: fx.ids.uom,
      status_code: 'RECEIVED', due_date: new Date(`${day(1)}T00:00:00.000Z`),
    } });
    return (await prisma.production_plan.create({ data: {
      production_order_id: order.production_order_id, plan_no: `${key}-PP`, plan_date: new Date(`${date}T00:00:00.000Z`), planned_qty: 100,
      uom_id: fx.ids.uom, bom_id: fx.ids.bom, routing_id: fx.ids.routing, status_code: status, planned_line_id: lineId, planned_shift_id: shift[shiftKey], line_sequence_no: lineSequenceNo,
    } })).production_plan_id;
  }
  /** 그 계획의 주간 W/O 하나 — 그날 08:00~20:00. */
  async function workOrder(planId: bigint, date: string, status: string, extra: { lineId?: bigint; moldId?: bigint; from?: string; to?: string } = {}) {
    const id = await fx.workOrder({ plantKey: 'P1', lineId: extra.lineId ?? line, operation: 'XYZ', productionDate: date, planId });
    await prisma.work_order.update({ where: { work_order_id: id }, data: {
      status_code: status, planned_mold_id: extra.moldId ?? null,
      planned_start_at: zonedToUtc(date, extra.from ?? '08:00:00', HANOI), planned_end_at: zonedToUtc(date, extra.to ?? '20:00:00', HANOI),
    } });
    return id;
  }
  const preview = (planId: bigint, workingDays: number) =>
    request(app.getHttpServer()).post(`${PLANS}/${planId}:preview-postpone`).set('Cookie', fx.cookie).send({ workingDays });
  const postpone = (planId: bigint, workingDays: number, plans: { productionPlanId: number; versionNo: number }[], key = randomUUID()) =>
    request(app.getHttpServer()).post(`${PLANS}/${planId}:postpone`).set('Cookie', fx.cookie).set('Idempotency-Key', key)
      .send({ workingDays, reason: '금형 고장', plans });
  /** 미리 보기의 plans 를 밀기 본문으로. */
  const sendable = async (planId: bigint, workingDays: number) =>
    ((await preview(planId, workingDays).expect(200)).body.plans as { productionPlanId: number; versionNo: number }[])
      .map(({ productionPlanId, versionNo }) => ({ productionPlanId, versionNo }));
  const planRow = (id: bigint) => prisma.production_plan.findUniqueOrThrow({ where: { production_plan_id: id } });

  it('같은 라인의 뒤 계획이 근무일로 밀리고, 시작한 계획은 제자리에 둔다 — 그 칸에 닿아도 막지 않고, 저장하지 않는다', async () => {
    const a = await plan(day(0), 'DAY');
    await workOrder(a, day(0), 'RELEASED', { moldId: mold });
    const b = await plan(day(0), 'NIGHT', 'DRAFT');
    const c = await plan(day(1), 'DAY');
    await workOrder(c, day(1), 'PLANNED', { moldId: mold });
    const started = await plan(day(3), 'DAY');
    await workOrder(started, day(3), 'IN_PROGRESS');
    // 다른 라인이 화요일 10~12시에 같은 금형을 쓴다 — A 가 화요일로 밀리면 겹친다. C 의 지금 자리(화요일)와는 같은 라인이라 보지 않는다.
    const rivalPlan = await plan(day(1), 'DAY', 'CONFIRMED', otherLine);
    const rival = await workOrder(rivalPlan, day(1), 'RELEASED', { lineId: otherLine, moldId: mold, from: '10:00:00', to: '12:00:00' });
    const before = await prisma.production_plan.findUniqueOrThrow({ where: { production_plan_id: a } });

    const { body } = await preview(a, 1).expect(200);

    expect(body.productionLineId).toBe(Number(line));
    expect(body.plans.map((row: { productionPlanId: number; fromDate: string; toDate: string }) => [row.productionPlanId, row.fromDate, row.toDate])).toEqual([
      [Number(a), day(0), day(1)],
      [Number(b), day(0), day(1)],
      // 수요일은 휴일이라 건너뛴다.
      [Number(c), day(1), day(3)],
    ]);
    expect(body.plans[0]).toMatchObject({ workOrderCount: 1, releasedWorkOrderCount: 1, materialIssued: false, dueDate: day(1), dueDateExceeded: false });
    expect(body.plans[2]).toMatchObject({ dueDateExceeded: true });
    expect(body.stayed).toEqual([expect.objectContaining({ productionPlanId: Number(started), planDate: day(3), reasonCode: 'WORK_STARTED' })]);
    const rivalNo = (await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: rival } })).work_order_no;
    expect(body.blockers).toEqual([
      expect.objectContaining({ productionPlanId: Number(a), code: 'MOLD_DOUBLE_BOOKED', message: expect.stringContaining(rivalNo) }),
    ]);
    expect(await prisma.production_plan.findUniqueOrThrow({ where: { production_plan_id: a } })).toMatchObject({ plan_date: before.plan_date, version_no: before.version_no });
  });

  it('밀린 계획끼리 같은 칸에 닿아도 막지 않는다 — 휴일에 앉은 계획이 앞 계획과 같은 날로 간다', async () => {
    const own = await fx.line('P1', 'L5', null);
    await plan(day(1), 'DAY', 'CONFIRMED', own);
    await plan(day(2), 'DAY', 'CONFIRMED', own);

    const { body } = await preview(await plan(day(0), 'NIGHT', 'CONFIRMED', own), 1).expect(200);

    // 월 야간 → 화 야간 · 화 주간 → 목 주간(수요일 휴일) · 수(휴일) 주간 → 목 주간.
    expect(body.plans.map((row: { toDate: string }) => row.toDate)).toEqual([day(1), day(3), day(3)]);
    expect(body.blockers).toEqual([]);
  });

  it('앞 계획과 앞 교대는 밀지 않고, 근무일을 판정할 수 없는 날을 지나면 막는다', async () => {
    const own = await fx.line('P1', 'L3', null);
    const earlier = await plan(addDays(mon, 7), 'DAY', 'CONFIRMED', own);
    const chosen = await plan(addDays(mon, 7), 'NIGHT', 'CONFIRMED', own);

    const { body } = await preview(chosen, 1).expect(200);

    // 다음 주는 정책이 끝나 판정 불가다.
    expect(body.plans.map((row: { productionPlanId: number }) => row.productionPlanId)).toEqual([Number(chosen)]);
    expect(body.plans[0].toDate).toBeNull();
    expect(body.blockers).toEqual([expect.objectContaining({ productionPlanId: Number(chosen), code: 'PLAN_DATE_UNDETERMINED' })]);
    expect(body.plans.some((row: { productionPlanId: number }) => row.productionPlanId === Number(earlier))).toBe(false);
  });

  it('작업을 시작했거나 투입이 있는 계획을 고르면 STATE_LOCKED 이고 셈하지 않는다', async () => {
    const own = await fx.line('P1', 'L4', null);
    const started = await plan(day(0), 'DAY', 'CONFIRMED', own);
    await workOrder(started, day(0), 'SUSPENDED', { lineId: own });
    const fed = await plan(day(1), 'DAY', 'CONFIRMED', own);
    const released = await workOrder(fed, day(1), 'RELEASED', { lineId: own });
    const lot = await prisma.lot.create({ data: {
      lot_no: `${PREFIX}-LOT`, item_id: fx.items.X, lot_type_code: 'MATERIAL', plant_id: plantId, initial_qty: 10, uom_id: fx.ids.uom,
      source_type_code: 'GOODS_RECEIPT', source_id: 0, status_code: 'NORMAL', lifecycle_status_code: 'ACTIVE',
    } });
    await prisma.material_consumption.create({ data: {
      consumption_no: `${PREFIX}-C`, work_order_id: released, item_id: fx.items.X, lot_id: lot.lot_id, consumption_type_code: 'NORMAL',
      input_qty: 1, uom_id: fx.ids.uom, occurred_at: new Date(), status_code: 'RECORDED', idempotency_key: `${PREFIX}-K`, created_by: fx.ids.user,
    } });

    for (const id of [started, fed]) {
      const { body } = await preview(id, 1).expect(200);
      expect(body).toMatchObject({ plans: [], stayed: [], blockers: [expect.objectContaining({ productionPlanId: Number(id), code: 'STATE_LOCKED' })] });
    }
  });

  it('실적이 있는 배포 W/O 가 있는 계획 — 뒤 계획이면 RESULT_RECORDED 로 제자리, 고르면 STATE_LOCKED 다', async () => {
    const own = await fx.line('P1', 'L4R', null);
    const chosen = await plan(day(0), 'DAY', 'CONFIRMED', own);
    const recorded = await plan(day(1), 'DAY', 'CONFIRMED', own);
    await fx.result(await workOrder(recorded, day(1), 'RELEASED', { lineId: own }), 5);

    const { body } = await preview(chosen, 1).expect(200);
    expect(body.stayed).toEqual([expect.objectContaining({ productionPlanId: Number(recorded), reasonCode: 'RESULT_RECORDED' })]);

    const locked = (await preview(recorded, 1).expect(200)).body;
    expect(locked).toMatchObject({ plans: [], stayed: [], blockers: [expect.objectContaining({ productionPlanId: Number(recorded), code: 'STATE_LOCKED' })] });
  });

  it('없는 계획은 404 다', async () => {
    await preview(999_999_999_999n, 1).expect(404);
  });
  describe('밀기', () => {
    it('미리 본 대로 계획일과 W/O 시각을 옮기고 번호·상태는 그대로 둔다 — ERP W/O 마다 기록하고, 같은 키 재전송은 다시 밀지 않는다', async () => {
      const own = await fx.line('P1', 'L6', null);
      const a = await plan(day(0), 'DAY', 'CONFIRMED', own);
      const work = await workOrder(a, day(0), 'RELEASED', { lineId: own });
      const b = await plan(day(1), 'DAY', 'DRAFT', own);
      const before = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: work } });
      const key = randomUUID();

      const sent = await sendable(a, 1);

      const { body } = await postpone(a, 1, sent, key).expect(200);
      const again = await postpone(a, 1, sent, key).expect(200);

      expect(body.plans.map((row: { productionPlanId: number; toDate: string; versionNo: number }) => [row.productionPlanId, row.toDate, row.versionNo]))
        .toEqual([[Number(a), day(1), 2], [Number(b), day(3), 2]]);
      expect(again.body).toEqual(body);
      expect(await planRow(a)).toMatchObject({ plan_date: new Date(`${day(1)}T00:00:00.000Z`), version_no: 2, plan_date_source_code: 'USER' });
      expect(await planRow(b)).toMatchObject({ plan_date: new Date(`${day(3)}T00:00:00.000Z`), version_no: 2 });
      expect(await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: work } })).toMatchObject({
        work_order_no: before.work_order_no, status_code: 'RELEASED', version_no: before.version_no + 1,
        planned_start_at: zonedToUtc(day(1), '08:00:00', HANOI), planned_end_at: zonedToUtc(day(1), '20:00:00', HANOI),
      });
      const orderIds = await Promise.all([a, b].map(async (id) => (await planRow(id)).production_order_id));
      const events = await prisma.audit_event.findMany({ where: { target_type_code: 'PRODUCTION_ORDER', target_id: { in: orderIds } }, orderBy: { target_id: 'asc' } });
      expect(events).toHaveLength(2);
      expect(events[0]).toMatchObject({ event_type_code: 'UPDATE', reason: '금형 고장', correlation_id: key, after_value: {
        eventCode: 'PLAN_POSTPONED', detail: { productionPlanId: Number(a), workingDays: 1, plans: [{ productionPlanId: Number(a), fromDate: day(0), toDate: day(1) }] },
      } });
    });

    it('미리 본 뒤 계획이 바뀌었으면 409 VERSION_CONFLICT 이고 아무것도 옮기지 않는다', async () => {
      const own = await fx.line('P1', 'L7', null);
      const a = await plan(day(0), 'DAY', 'CONFIRMED', own);
      const sent = await sendable(a, 1);
      // 미리 본 뒤 같은 라인 뒤에 계획이 하나 생겼다.
      await plan(day(1), 'NIGHT', 'DRAFT', own);

      const { body } = await postpone(a, 1, sent).expect(409);

      expect(body).toMatchObject({ code: 'VERSION_CONFLICT', conflictCause: 'user' });
      expect(await planRow(a)).toMatchObject({ plan_date: new Date(`${day(0)}T00:00:00.000Z`), version_no: 1 });
    });

    it('같은 교대에서는 순서가 늦은 계획만 밀고, 새 날에서는 시작한 계획 뒤에 앞뒤를 지켜 선다(사용자 2026-12-29)', async () => {
      const own = await fx.line('P1', 'L8', null);
      // 등록한 차례와 만드는 순서를 엇갈리게 둔다.
      const last = await plan(day(0), 'DAY', 'CONFIRMED', own, 9);
      const first = await plan(day(0), 'DAY', 'CONFIRMED', own, 1);
      const chosen = await plan(day(0), 'DAY', 'CONFIRMED', own, 2);
      const started = await plan(day(1), 'DAY', 'CONFIRMED', own, 4);
      await workOrder(started, day(1), 'IN_PROGRESS', { lineId: own });

      const { body } = await postpone(chosen, 1, await sendable(chosen, 1)).expect(200);

      expect(body.plans.map((row: { productionPlanId: number; toDate: string }) => [row.productionPlanId, row.toDate])).toEqual([[Number(chosen), day(1)], [Number(last), day(1)]]);
      const at = async (id: bigint) => { const row = await planRow(id); return [row.plan_date.toISOString().slice(0, 10), row.line_sequence_no]; };
      expect(await Promise.all([first, started, chosen, last].map(at))).toEqual([[day(0), 1], [day(1), 4], [day(1), 5], [day(1), 6]]);
    });

    it('시작한 계획을 고르면 400 screen 이고 아무것도 옮기지 않는다', async () => {
      const own = await fx.line('P1', 'L8S', null);
      const started = await plan(day(1), 'DAY', 'CONFIRMED', own);
      await workOrder(started, day(1), 'IN_PROGRESS', { lineId: own });

      const locked = await postpone(started, 1, [{ productionPlanId: Number(started), versionNo: 1 }]).expect(400);

      expect(locked.body.errors).toEqual([expect.objectContaining({ scope: 'screen', code: 'STATE_LOCKED' })]);
      expect(await planRow(started)).toMatchObject({ plan_date: new Date(`${day(1)}T00:00:00.000Z`), version_no: 1 });
    });

    it('출고 요청 작업일을 새 생산일의 직전 근무일로 옮기고, 배포된 요청은 새 작업일이 오늘 뒤면 피킹을 닫고 대기로 되돌린다', async () => {
      const wh = await fx.warehouse(plantId, 'S-A');
      for (const item of ['X', 'Y', 'Z'] as const) await fx.stock(wh, item, 1000);
      const own = await fx.line('P1', 'L9', await fx.department('S-D', [wh.warehouseId]));
      const today = localDate(new Date(), HANOI);
      const tomorrow = workDateAfter(today, 5, 1);
      /** 확정 계획 하나 · 그날 주간 W/O 를 배포한다 — 출고 요청이 생긴다. */
      const released = async (date: string) => {
        const id = await plan(date, 'DAY', 'CONFIRMED', own);
        const work = await fx.workOrder({ plantKey: 'P1', lineId: own, operation: 'XYZ', productionDate: date, planId: id });
        await prisma.work_order.update({ where: { work_order_id: work }, data: {
          planned_start_at: zonedToUtc(date, '08:00:00', HANOI), planned_end_at: zonedToUtc(date, '20:00:00', HANOI),
        } });
        await fx.release(work).expect(200);
        const [request] = await fx.requests(work);
        return { id, request };
      };
      // 다음 근무일 생산은 작업일이 오늘 이전이라 바로 배포(피킹 지시)되고, 먼 날 생산은 대기다.
      const near = await released(tomorrow);
      const far = await released(day(0));
      expect([near.request.status_code, far.request.status_code]).toEqual(['REGISTERED', 'WAITING']);

      await postpone(near.id, 1, await sendable(near.id, 1)).expect(200);

      const nearAfter = await prisma.material_issue_request.findUniqueOrThrow({ where: { material_issue_request_id: near.request.material_issue_request_id } });
      const farAfter = await prisma.material_issue_request.findUniqueOrThrow({ where: { material_issue_request_id: far.request.material_issue_request_id } });
      expect(nearAfter).toMatchObject({ status_code: 'WAITING', released_at: null, issue_work_date: new Date(`${tomorrow}T00:00:00.000Z`) });
      expect(farAfter).toMatchObject({ status_code: 'WAITING', issue_work_date: new Date(`${issueWorkDate(day(1), 5)}T00:00:00.000Z`) });
      expect((await fx.pickings(near.request.material_issue_request_id)).map((row) => row.status_code)).toEqual(['CANCELLED']);
      const events = await prisma.audit_event.findMany({ where: { target_type_code: 'MATERIAL_ISSUE_REQUEST', target_id: near.request.material_issue_request_id }, orderBy: { audit_event_id: 'asc' } });
      expect(events.slice(-2).map((event) => (event.after_value as { eventCode: string }).eventCode)).toEqual(['ISSUE_DATE_CHANGED', 'REVERTED_TO_WAITING']);
    });
  });
});
