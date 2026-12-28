/** 라인 예상 시각 (e2e) — `GET /planning/line-schedules`(사용자 결정 2026-12-29). 시각 계산 규칙은 `schedule.spec.ts` 가 보고, 여기는 DB 에서 읽는 값을 본다. */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import Ajv2020 from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { SESSION_COOKIE } from '../src/auth/session-cookie';
import { LineScheduleService } from '../src/planning/line-schedule/line-schedule.service';
import { PrismaService } from '../src/prisma/prisma.service';

const PREFIX = `E2E_LS_${randomUUID().slice(0, 8)}`;
/** 현지 시각 `MM-DD HH:mm`(2027년 · 하노이). */
const at = (text: string): Date => new Date(`2027-${text.replace(' ', 'T')}:00+07:00`);
const show = (iso: string | null): string | null => (iso === null ? null : new Date(Date.parse(iso) + 7 * 3_600_000).toISOString().slice(5, 16).replace('T', ' '));

describe('라인 예상 시각 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let cookie = '';
  let scopedCookie = '';
  const id: Record<string, bigint> = {};
  let seq = 0;

  const read = async (lineId: bigint, from: string, to: string, now: string) => {
    const { items } = await app.get(LineScheduleService).read({ plantId: Number(id.plant), plannedLineId: Number(lineId), planDateFrom: from, planDateTo: to }, Number(id.user), at(now));
    return items[0].plans;
  };
  const times = async (...args: Parameters<typeof read>) =>
    (await read(...args)).map((plan) => [plan.progressCode, show(plan.expectedStartAt), show(plan.expectedEndAt), plan.delayMinutes, plan.exceedsShift]);
  const line = async (code: string) => (await prisma.production_line.create({ data: { plant_id: id.plant, line_code: `${PREFIX}_${code}`, line_name: code } })).production_line_id;
  const plan = async (lineId: bigint, item: 'A' | 'B', day: string, qty: number, extra: object = {}) => {
    seq += 1;
    const order = await prisma.production_order.create({ data: {
      production_order_no: `${PREFIX}_PO${seq}`, business_unit_id: id.unit, plant_id: id.plant, item_id: id[item], order_qty: qty, uom_id: id.uom, status_code: 'RECEIVED',
    } });
    return (await prisma.production_plan.create({ data: {
      production_order_id: order.production_order_id, plan_no: `${PREFIX}_PP${seq}`, plan_date: new Date(day), planned_qty: qty, uom_id: id.uom, bom_id: id[`bom${item}`], routing_id: id[`routing${item}`],
      planned_line_id: lineId, planned_shift_id: id.day, line_sequence_no: seq, status_code: 'CONFIRMED', ...extra,
    } })).production_plan_id;
  };
  /** 그 계획의 W/O 와 작업 하나 — `good` 만큼 만들었다. */
  const work = async (planId: bigint, item: 'A' | 'B', qty: number, good: number, startedAt: string, extra: object = {}) => {
    const workOrder = await prisma.work_order.create({ data: {
      work_order_no: `${PREFIX}_WO${String(planId)}_${randomUUID().slice(0, 4)}`, production_plan_id: planId, routing_operation_id: id[`operation${item}`], item_id: id[item], order_qty: qty, uom_id: id.uom,
      status_code: 'IN_PROGRESS', ...extra,
    } });
    await prisma.work_order_result_total.upsert({ where: { work_order_id: workOrder.work_order_id }, create: { work_order_id: workOrder.work_order_id, good_qty: good }, update: { good_qty: good } });
    await prisma.work_session.create({ data: {
      work_order_id: workOrder.work_order_id, session_no: 1, terminal_id: id.terminal, started_at: at(startedAt), status_code: 'RUNNING', idempotency_key: randomUUID(),
    } });
    return {
      made: (qtyNow: number) => prisma.work_order_result_total.update({ where: { work_order_id: workOrder.work_order_id }, data: { good_qty: qtyNow } }),
      stop: (endedAt: string) => prisma.work_session.updateMany({ where: { work_order_id: workOrder.work_order_id }, data: { status_code: 'ENDED', ended_at: at(endedAt) } }),
    };
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    const base = await prisma.plant.findFirstOrThrow({ orderBy: { plant_id: 'asc' } });
    const plant = async (code: string) => (await prisma.plant.create({ data: {
      plant_code: `${PREFIX}_${code}`, plant_name: code, legal_entity_id: base.legal_entity_id, business_unit_id: base.business_unit_id, timezone_code: 'Asia/Ho_Chi_Minh',
    } })).plant_id;
    id.plant = await plant('P');
    id.other = await plant('Q');
    id.unit = base.business_unit_id as bigint;
    id.uom = (await prisma.uom.findFirstOrThrow({ where: { decimal_scale: 0 } })).uom_id;
    const time = (text: string) => new Date(`1970-01-01T${text}:00Z`);
    id.day = (await prisma.shift.create({ data: { plant_id: id.plant, shift_code: `${PREFIX}_D`, shift_name: '주간', start_time: time('06:00'), end_time: time('18:00') } })).shift_id;
    id.night = (await prisma.shift.create({ data: { plant_id: id.plant, shift_code: `${PREFIX}_N`, shift_name: '야간', start_time: time('18:00'), end_time: time('06:00'), crosses_midnight: true } })).shift_id;
    id.terminal = (await prisma.terminal.create({ data: { terminal_code: `${PREFIX}_T`, plant_id: id.plant, terminal_type_code: 'POP', status_code: 'RUNNING' } })).terminal_id;
    id.process = (await prisma.process.create({ data: { plant_id: id.plant, process_code: `${PREFIX}_P`, process_name: '사출', process_type_code: 'MACHINING' } })).process_id;
    // A 는 금형 없이 36초에 1개, B 는 금형(사용 캐비티 2)으로 36초에 2개.
    for (const item of ['A', 'B'] as const) {
      id[item] = (await prisma.item.create({ data: { item_code: `${PREFIX}_${item}`, item_name: item, item_type_code: 'FINISHED', base_uom_id: id.uom } })).item_id;
      id[`routing${item}`] = (await prisma.routing.create({ data: { item_id: id[item], routing_code: `${PREFIX}_R${item}`, routing_version: 1, status_code: 'CONFIRMED' } })).routing_id;
      id[`operation${item}`] = (await prisma.routing_operation.create({ data: {
        routing_id: id[`routing${item}`], operation_seq: 10, process_id: id.process, operation_name: '사출', standard_cycle_time_sec: 36, mold_required: item === 'B',
      } })).routing_operation_id;
      id[`bom${item}`] = (await prisma.bom.create({ data: {
        parent_item_id: id[item], bom_code: `${PREFIX}_B${item}`, bom_version: 1, status_code: 'CONFIRMED', effective_from: new Date('2026-01-01'), base_qty: 1, base_uom_id: id.uom,
      } })).bom_id;
    }
    id.mold = (await prisma.mold.create({ data: { plant_id: id.plant, mold_code: `${PREFIX}_M`, mold_name: 'M', status_code: 'IN_SERVICE', tool_type_code: 'MOLD', cavity_count: 2 } })).mold_id;
    await prisma.item_resource_map.create({ data: { plant_id: id.plant, item_id: id.B, mold_id: id.mold, is_default: true } });
    // 03-02 는 공장 휴일.
    id.calendar = (await prisma.work_calendar.create({ data: { calendar_code: `${PREFIX}_C`, calendar_name: 'C' } })).work_calendar_id;
    await prisma.work_calendar_application.create({ data: { work_calendar_id: id.calendar, target_type_code: 'PLANT', target_id: id.plant, effective_from: new Date('2027-01-01') } });
    await prisma.work_calendar_day.create({ data: { work_calendar_id: id.calendar, calendar_date: new Date('2027-03-02'), day_type_code: 'HOLIDAY' } });

    const role = await prisma.role.create({ data: { role_code: `${PREFIX}_ROLE`, role_name: PREFIX } });
    await prisma.role_permission.create({ data: { role_id: role.role_id, permission_code: 'W-02-02' } });
    const user = async (code: string) => {
      const row = await prisma.app_user.create({ data: { login_id: `${PREFIX}_${code}`, user_name: code, status_code: 'EMPLOYED' } });
      await prisma.user_role.create({ data: { app_user_id: row.app_user_id, role_id: role.role_id } });
      return row.app_user_id;
    };
    const sign = (userId: bigint) => `${SESSION_COOKIE}=${app.get(JwtService).sign({ sub: Number(userId), typ: 'session' })}`;
    id.user = await user('U');
    cookie = sign(id.user);
    const scoped = await user('S');
    await prisma.user_data_scope.create({ data: { app_user_id: scoped, plant_id: id.other } });
    scopedCookie = sign(scoped);
  }, 120_000);

  afterAll(async () => {
    try {
      const mine = { startsWith: PREFIX };
      const works = { work_order: { work_order_no: mine } };
      await prisma.work_session.deleteMany({ where: works });
      await prisma.work_order_result_total.deleteMany({ where: works });
      await prisma.work_order.deleteMany({ where: { work_order_no: mine } });
      await prisma.production_plan.deleteMany({ where: { plan_no: mine } });
      await prisma.production_order.deleteMany({ where: { production_order_no: mine } });
      await prisma.work_calendar_day.deleteMany({ where: { work_calendar_id: id.calendar } });
      await prisma.work_calendar_application.deleteMany({ where: { work_calendar_id: id.calendar } });
      await prisma.work_calendar.deleteMany({ where: { work_calendar_id: id.calendar } });
      await prisma.item_resource_map.deleteMany({ where: { plant_id: id.plant } });
      await prisma.mold.deleteMany({ where: { mold_code: mine } });
      await prisma.bom.deleteMany({ where: { bom_code: mine } });
      await prisma.routing_operation.deleteMany({ where: { routing: { routing_code: mine } } });
      await prisma.routing.deleteMany({ where: { routing_code: mine } });
      await prisma.item.deleteMany({ where: { item_code: mine } });
      await prisma.process.deleteMany({ where: { process_code: mine } });
      await prisma.terminal.deleteMany({ where: { terminal_code: mine } });
      await prisma.shift.deleteMany({ where: { plant_id: id.plant } });
      await prisma.production_line.deleteMany({ where: { plant_id: id.plant } });
      const users = { app_user: { login_id: mine } };
      await prisma.user_data_scope.deleteMany({ where: users });
      await prisma.user_role.deleteMany({ where: users });
      await prisma.role_permission.deleteMany({ where: { role: { role_code: mine } } });
      await prisma.role.deleteMany({ where: { role_code: mine } });
      await prisma.app_user.deleteMany({ where: { login_id: mine } });
      await prisma.plant.deleteMany({ where: { plant_code: mine } });
    } finally {
      await app.close();
    }
  });

  it('계획대로 → 늦게 시작 → 만드는 중 → 다 만듦 — 앞 계획이 바뀌면 뒤 계획의 예상 시각이 따라간다', async () => {
    const own = await line('L1');
    const first = await plan(own, 'A', '2027-03-01', 900);
    await plan(own, 'B', '2027-03-01', 400);
    const see = (now: string) => times(own, '2027-03-01', '2027-03-01', now);

    // A 9시간, 금형 교체 + 퍼징 2시간, B 2시간(36초에 2개).
    const before = await read(own, '2027-03-01', '2027-03-01', '02-28 12:00');
    expect(before.map((row) => [row.setupMinutes, show(row.plannedStartAt), show(row.plannedEndAt), show(row.expectedSetupStartAt)])).toEqual([
      [0, '03-01 06:00', '03-01 15:00', '03-01 06:00'], [120, '03-01 17:00', '03-01 19:00', '03-01 15:00'],
    ]);
    expect(await see('02-28 12:00')).toEqual([['NOT_STARTED', '03-01 06:00', '03-01 15:00', 0, false], ['NOT_STARTED', '03-01 17:00', '03-01 19:00', 0, true]]);

    const working = await work(first, 'A', 900, 0, '03-01 07:30');
    expect(await see('03-01 07:30')).toEqual([['IN_PROGRESS', '03-01 07:30', '03-01 16:30', 90, false], ['NOT_STARTED', '03-01 18:30', '03-01 20:30', 90, true]]);
    await working.made(300);
    expect(await see('03-01 12:00')).toEqual([['IN_PROGRESS', '03-01 07:30', '03-01 18:00', 180, false], ['NOT_STARTED', '03-01 20:00', '03-01 22:00', 180, true]]);
    // W/O 를 마감하지 않았어도 다 만들고 작업을 끝냈으면 그때 끝난 것이다. 재작업 W/O 는 계획의 진행이 아니다.
    await working.made(900);
    await working.stop('03-01 17:00');
    await work(first, 'A', 5, 0, '03-01 05:00', { work_order_type_code: 'REWORK' });
    expect(await see('03-01 20:00')).toEqual([['FINISHED', '03-01 07:30', '03-01 17:00', 120, false], ['NOT_STARTED', '03-01 22:00', '03-02 00:00', 300, true]]);
  });

  it('라인의 예상 중단 비율만큼 오래 걸리고, 사람이 정한 준비 시간을 쓴다', async () => {
    const own = await line('L2');
    await prisma.production_line.update({ where: { production_line_id: own }, data: { expected_stop_pct: 10 } });
    await plan(own, 'A', '2027-03-01', 900, { setup_minutes: 30 });
    expect(await times(own, '2027-03-01', '2027-03-01', '02-28 12:00')).toEqual([['NOT_STARTED', '03-01 06:30', '03-01 16:30', 0, false]]);
  });

  it('휴일은 건너뛰되 계획을 세운 휴일에는 일한다', async () => {
    const own = await line('L3');
    await plan(own, 'A', '2027-03-01', 3000);
    expect((await times(own, '2027-03-01', '2027-03-03', '02-28 12:00'))[0][2]).toBe('03-03 12:00');
    await plan(own, 'A', '2027-03-02', 100);
    expect((await times(own, '2027-03-01', '2027-03-03', '02-28 12:00')).map((row) => row[2])).toEqual(['03-02 12:00', '03-02 13:00']);
  });

  it('물은 기간 밖의 계획도 라인을 쓴다고 세어, 기간을 바꿔 물어도 같은 계획의 예상 시각이 같다', async () => {
    const own = await line('L4');
    const running = await plan(own, 'A', '2027-02-20', 200);
    const stopped = await plan(own, 'A', '2027-02-22', 200);
    await plan(own, 'A', '2027-03-03', 200);
    await plan(own, 'A', '2027-03-04', 100);
    // 03-04 새벽 — 전날 계획(2시간)이 아직이고, 오래전 계획 하나는 지금 돌고(1시간 30분 남음) 하나는 어제 멈췄다(1시간 남음).
    await work(running, 'A', 200, 50, '03-04 04:00');
    await (await work(stopped, 'A', 200, 100, '03-03 10:00')).stop('03-03 11:00');
    const expected = ['NOT_STARTED', '03-04 09:00', '03-04 10:00', 180, false];
    expect(await times(own, '2027-03-04', '2027-03-04', '03-04 04:30')).toEqual([expected]);
    expect((await times(own, '2027-03-01', '2027-03-10', '03-04 04:30')).at(-1)).toEqual(expected);
  });

  it('교대가 끝나거나 작업을 멈춘 지 3일이 지난 계획은 예상 끝이 없고 뒤 계획을 밀지 않는다', async () => {
    const own = await line('L6');
    await plan(own, 'A', '2027-03-03', 500);
    const stopped = await plan(own, 'A', '2027-03-03', 500);
    const session = await work(stopped, 'A', 500, 100, '03-04 08:00');
    await session.stop('03-04 09:00');
    await plan(own, 'A', '2027-03-08', 100);
    const see = async (now: string) => (await read(own, '2027-03-03', '2027-03-08', now)).map((row) => [row.isStale, show(row.expectedEndAt)]);
    // 03-06 18:00 이 첫 계획의 3일째 — 둘째는 03-04 09:00 에 멈춰 03-07 09:00 까지 센다.
    expect(await see('03-06 17:59')).toEqual([[false, '03-07 02:59'], [false, '03-06 21:59'], [false, '03-08 07:00']]);
    expect(await see('03-07 08:59')).toEqual([[true, null], [false, '03-07 12:59'], [false, '03-08 07:00']]);
    expect(await see('03-07 09:01')).toEqual([[true, null], [true, null], [false, '03-08 07:00']]);
  });

  it('라인이 멈췄다 다시 돌면 같은 품목이어도 퍼징한다 — 물은 기간 바로 앞 계획의 교대까지 본다', async () => {
    const own = await line('L7');
    await plan(own, 'B', '2027-03-01', 200);
    await plan(own, 'B', '2027-03-03', 200);
    await plan(own, 'B', '2027-03-03', 200, { planned_shift_id: id.night });
    await plan(own, 'B', '2027-03-04', 200);
    // 첫 계획은 앞이 없어 금형 교체까지 들고, 03-02 는 휴일이라 멈췄고, 그 뒤로는 이어진다.
    expect((await read(own, '2027-03-01', '2027-03-04', '02-28 12:00')).map((row) => row.setupMinutes)).toEqual([120, 60, 0, 0]);
    const plannedStart = async (from: string) => show((await read(own, from, '2027-03-04', '03-20 12:00'))[0].plannedStartAt);
    expect([await plannedStart('2027-03-03'), await plannedStart('2027-03-04')]).toEqual(['03-03 07:00', '03-04 06:00']);
  });

  it('취소된 계획과 라인·교대가 없는 계획은 싣지 않는다', async () => {
    const own = await line('L5');
    const cancelled = await plan(own, 'A', '2027-03-01', 100);
    await work(cancelled, 'A', 100, 0, '03-01 06:00', { status_code: 'CANCELLED' });
    await plan(own, 'A', '2027-03-01', 100, { planned_shift_id: null });
    const kept = await plan(own, 'A', '2027-03-01', 100);
    expect((await read(own, '2027-03-01', '2027-03-01', '02-28 12:00')).map((row) => row.productionPlanId)).toEqual([Number(kept)]);
  });

  it('응답이 계약 모양이고, 기간·라인·공장이 틀리면 400, 범위 밖 공장은 403 이다', async () => {
    const get = (query: object, session = cookie) => request(app.getHttpServer()).get('/api/planning/line-schedules').set('Cookie', session)
      .query({ plantId: Number(id.plant), planDateFrom: '2027-03-01', planDateTo: '2027-03-31', ...query });
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    addFormats(ajv);
    for (const f of ['int64', 'int32', 'double', 'float']) ajv.addFormat(f, true);
    ajv.addSchema(JSON.parse(readFileSync(join(__dirname, '../contracts/production-02생산실행.json'), 'utf8')) as object, 'https://omf-mes.invalid/contract');
    const valid = ajv.compile({ $ref: 'https://omf-mes.invalid/contract#/components/schemas/LineScheduleResponse' });
    const response = await get({}).expect(200);
    expect(valid(response.body)).toBe(true);
    expect(response.body.items.length).toBeGreaterThan(1);

    const errorOf = async (query: object) => (await get(query).expect(400)).body.errors.map((error: { field: string; code: string }) => [error.field, error.code]);
    expect(await errorOf({ planDateTo: '2027-02-28' })).toEqual([['planDateTo', 'RANGE']]);
    expect(await errorOf({ planDateTo: '2027-04-01' })).toEqual([['planDateTo', 'RANGE']]);
    expect(await errorOf({ plantId: 999_999_999 })).toEqual([['plantId', 'INVALID']]);
    const elsewhere = await prisma.production_line.findFirst({ where: { plant_id: { not: id.plant } } });
    expect(await errorOf({ plannedLineId: Number(elsewhere?.production_line_id ?? 999_999_999) })).toEqual([['plannedLineId', 'INVALID']]);
    expect((await get({}, scopedCookie).expect(403)).body.errors[0].code).toBe('PERMISSION_DENIED');
  });
});
