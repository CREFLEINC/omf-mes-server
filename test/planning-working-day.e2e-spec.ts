/**
 * 생산계획 근무일 판정 조회 (e2e) — `POST /planning/working-days:resolve`.
 *
 * 라인 캘린더 > 상위 라인 > 공장 캘린더(적용 층 순서, 고른 캘린더에 날짜가 없으면 내려가지 않는다) > 공장 근무일 정책 > 판정 불가.
 * ⚠ 이 시험 데이터로 «규칙»만 본다 — 실데이터 검증이 아니다.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import Ajv2020, { ValidateFunction } from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { SESSION_COOKIE } from '../src/auth/session-cookie';
import { PrismaService } from '../src/prisma/prisma.service';

const PREFIX = `E2E_WD_${randomUUID().slice(0, 8)}`;
const PATH = '/api/planning/working-days:resolve';

function resultValidator(): ValidateFunction {
  const contract = JSON.parse(readFileSync(join(__dirname, '../contracts/production-02생산실행.json'), 'utf8')) as object;
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  for (const f of ['int64', 'int32', 'double', 'float', 'binary', 'password']) ajv.addFormat(f, true);
  ajv.addSchema(contract, 'https://omf-mes.invalid/contract');
  return ajv.compile({ $ref: 'https://omf-mes.invalid/contract#/components/schemas/PlanningWorkingDayResolveResult' });
}

interface Day {
  date: string;
  statusCode: string;
  sourceCode: string;
  workCalendarId: number | null;
  appliedProductionLineId: number | null;
  reasonCode: string | null;
  remarks: string | null;
  startTime: string | null;
  endTime: string | null;
  weeklyWorkingDays: number | null;
}

describe('생산계획 근무일 판정 조회 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let cookie: string;
  let deniedCookie: string;
  let scopedCookie: string;
  const id: Record<string, bigint> = {};
  const userIds: bigint[] = [];
  const roleIds: bigint[] = [];

  const resolve = (targets: object[], session = cookie) =>
    request(app.getHttpServer()).post(PATH).set('Cookie', session).send({ targets });
  const daysOf = async (plant: bigint, line: bigint | null, from: string, to: string): Promise<Map<string, Day>> => {
    const response = await resolve([{ plantId: Number(plant), productionLineId: line === null ? null : Number(line), from, to }]).expect(200);
    return new Map((response.body.items[0].days as Day[]).map((day) => [day.date, day]));
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);

    const base = await prisma.plant.findFirstOrThrow({ orderBy: { plant_id: 'asc' } });
    const plant = async (suffix: string) => (await prisma.plant.create({
      data: { plant_code: `${PREFIX}_${suffix}`, plant_name: `${PREFIX} ${suffix}`, legal_entity_id: base.legal_entity_id, business_unit_id: base.business_unit_id, timezone_code: 'Asia/Ho_Chi_Minh' },
    })).plant_id;
    id.P = await plant('P');
    id.Q = await plant('Q');
    const line = async (code: string, plantId: bigint, parent: bigint | null = null) => (await prisma.production_line.create({
      data: { plant_id: plantId, line_code: `${PREFIX}_${code}`, line_name: code, parent_line_id: parent },
    })).production_line_id;
    id.PARENT = await line('PARENT', id.P);
    id.CHILD = await line('CHILD', id.P, id.PARENT);
    id.SIBLING = await line('SIBLING', id.P, id.PARENT);
    id.OFF = await line('OFF', id.P);
    id.Q_LINE = await line('QLINE', id.Q);

    const calendar = async (code: string, active = true) => (await prisma.work_calendar.create({
      data: { calendar_code: `${PREFIX}_${code}`, calendar_name: code, is_active: active },
    })).work_calendar_id;
    id.CAL_PLANT = await calendar('PLANT');
    id.CAL_PARENT = await calendar('PARENT');
    id.CAL_CHILD = await calendar('CHILD');
    id.CAL_OFF = await calendar('OFF', false);
    id.CAL_Q = await calendar('Q');
    const apply = (calendarId: bigint, type: string, target: bigint) => prisma.work_calendar_application.create({
      data: { work_calendar_id: calendarId, target_type_code: type, target_id: target, effective_from: new Date('2027-01-01') },
    });
    await apply(id.CAL_PLANT, 'PLANT', id.P);
    await apply(id.CAL_PARENT, 'EQUIPMENT_GROUP', id.PARENT);
    await apply(id.CAL_CHILD, 'EQUIPMENT_GROUP', id.CHILD);
    await apply(id.CAL_OFF, 'EQUIPMENT_GROUP', id.OFF);
    await apply(id.CAL_Q, 'PLANT', id.Q);

    const day = (calendarId: bigint, date: string, type: string, extra: object = {}) => prisma.work_calendar_day.create({
      data: { work_calendar_id: calendarId, calendar_date: new Date(date), day_type_code: type, ...extra },
    });
    await day(id.CAL_PLANT, '2027-03-02', 'HOLIDAY', { reason_code: 'PUBLIC_HOLIDAY', remarks: '공휴일' });
    await day(id.CAL_PLANT, '2027-03-03', 'PARTIAL', { work_start_time: new Date('1970-01-01T08:00:00Z'), work_end_time: new Date('1970-01-01T12:00:00Z') });
    await day(id.CAL_PLANT, '2027-03-06', 'WORKING', { reason_code: 'MAKEUP_WORKING_DAY' });
    await day(id.CAL_PARENT, '2027-03-04', 'HOLIDAY');
    await day(id.CAL_CHILD, '2027-03-05', 'HOLIDAY');
    await day(id.CAL_OFF, '2027-03-01', 'HOLIDAY');
    await day(id.CAL_Q, '2027-03-02', 'HOLIDAY');

    await prisma.operation_policy.create({
      data: { policy_code: 'WEEKLY_WORKING_DAYS', plant_id: id.P, value_numeric: 5, effective_from: new Date('2027-01-01'), effective_to: new Date('2027-03-07') },
    });
    await prisma.operation_policy.create({
      data: { policy_code: 'WEEKLY_WORKING_DAYS', plant_id: id.P, value_numeric: 6, effective_from: new Date('2027-03-08') },
    });

    const jwt = app.get(JwtService);
    const sign = (userId: bigint) => `${SESSION_COOKIE}=${jwt.sign({ sub: Number(userId), typ: 'session' })}`;
    cookie = sign(await makeUser('PLANNER', 'W-02-02'));
    deniedCookie = sign(await makeUser('DENIED', 'W-CO-14'));
    const scoped = await makeUser('SCOPED', 'W-02-02');
    await prisma.user_data_scope.create({ data: { app_user_id: scoped, plant_id: id.Q } });
    scopedCookie = sign(scoped);
  }, 120_000);

  afterAll(async () => {
    try {
      const calendars = [id.CAL_PLANT, id.CAL_PARENT, id.CAL_CHILD, id.CAL_OFF, id.CAL_Q].filter(Boolean);
      await prisma.work_calendar_day.deleteMany({ where: { work_calendar_id: { in: calendars } } });
      await prisma.work_calendar_application.deleteMany({ where: { work_calendar_id: { in: calendars } } });
      await prisma.work_calendar.deleteMany({ where: { work_calendar_id: { in: calendars } } });
      await prisma.operation_policy.deleteMany({ where: { plant_id: { in: [id.P, id.Q] } } });
      await prisma.production_line.deleteMany({ where: { production_line_id: { in: [id.CHILD, id.SIBLING, id.OFF, id.Q_LINE] } } });
      await prisma.production_line.deleteMany({ where: { production_line_id: id.PARENT } });
      await prisma.user_data_scope.deleteMany({ where: { app_user_id: { in: userIds } } });
      await prisma.plant.deleteMany({ where: { plant_id: { in: [id.P, id.Q] } } });
      await prisma.user_role.deleteMany({ where: { role_id: { in: roleIds } } });
      await prisma.role_permission.deleteMany({ where: { role_id: { in: roleIds } } });
      await prisma.role.deleteMany({ where: { role_id: { in: roleIds } } });
      await prisma.app_user.deleteMany({ where: { app_user_id: { in: userIds } } });
    } finally {
      await app.close();
    }
  });

  async function makeUser(suffix: string, permission: string): Promise<bigint> {
    const user = await prisma.app_user.create({ data: { login_id: `${PREFIX}_${suffix}`, user_name: `${PREFIX} ${suffix}`, status_code: 'EMPLOYED' } });
    userIds.push(user.app_user_id);
    const role = await prisma.role.create({ data: { role_code: `${PREFIX}_${suffix}`, role_name: `근무일 판정 시험 ${suffix}` } });
    roleIds.push(role.role_id);
    await prisma.role_permission.create({ data: { role_id: role.role_id, permission_code: permission } });
    await prisma.user_role.create({ data: { app_user_id: user.app_user_id, role_id: role.role_id } });
    return user.app_user_id;
  }

  it('표준 C/T가 주어지면 교대마다 휴식을 뺀 가동 시간으로 교대별·일별 상한을 계산한다 — 휴일도 같은 값, 부분 가동일은 겹친 만큼 (사용자 2026-12-02)', async () => {
    const time = (value: string) => new Date(`1970-01-01T${value}Z`);
    const day = await prisma.shift.create({
      data: {
        plant_id: id.P, shift_code: 'AA322', shift_name: 'AA322', start_time: time('08:00:00'), end_time: time('16:00:00'),
        shift_break: { create: [{ break_name: '점심', start_time: time('12:00:00'), end_time: time('13:00:00') }] },
      },
    });
    const night = await prisma.shift.create({
      data: {
        plant_id: id.P, shift_code: 'AA322N', shift_name: 'AA322N', start_time: time('20:00:00'), end_time: time('04:00:00'), crosses_midnight: true,
        shift_break: { create: [{ break_name: '야식', start_time: time('23:45:00'), end_time: time('00:15:00') }] },
      },
    });
    try {
      const period = { plantId: Number(id.P), from: '2027-03-01', to: '2027-03-03' };
      const response = await resolve([
        { ...period, capacity: { cycleTimeSec: 60, decimalScale: 0 } },
        period,
        { ...period, capacity: { cycleTimeSec: 60, decimalScale: 0, cycleQty: 2 } },
      ]).expect(200);
      expect(resultValidator()(response.body)).toBe(true);
      const shifts = (dayShifts: { shiftId: number; availableSeconds: number; capacityQty: number }[]) => dayShifts.map((item) => [item.shiftId, item.availableSeconds, item.capacityQty]);
      const [working, holiday, partial] = response.body.items[0].days;
      /* 주간 8h − 점심 1h, 야간 8h − 자정을 넘는 야식 30분 — 하루는 둘의 합집합. */
      expect(working).toMatchObject({ statusCode: 'WORKING', capacityQty: 870 });
      expect(shifts(working.shifts)).toEqual([[Number(day.shift_id), 25200, 420], [Number(night.shift_id), 27000, 450]]);
      expect(holiday).toMatchObject({ statusCode: 'HOLIDAY', capacityQty: 870 });
      expect(shifts(holiday.shifts)).toEqual(shifts(working.shifts));
      /* 부분 가동 08:00~12:00 — 주간은 점심 전 4시간, 야간은 겹치지 않아 0. */
      expect(partial).toMatchObject({ statusCode: 'PARTIAL', capacityQty: 240 });
      expect(shifts(partial.shifts)).toEqual([[Number(day.shift_id), 14400, 240], [Number(night.shift_id), 0, 0]]);
      expect(response.body.items[1].days[0]).not.toHaveProperty('capacityQty');
      expect(response.body.items[1].days[0]).not.toHaveProperty('shifts');
      /* 기준 수량 2 — C/T 동안 2개라 최대 수량이 두 배다. */
      expect(response.body.items[2].days[0]).toMatchObject({ capacityQty: 1740 });
      expect(shifts(response.body.items[2].days[0].shifts)).toEqual([[Number(day.shift_id), 25200, 840], [Number(night.shift_id), 27000, 900]]);
    } finally {
      await prisma.shift.deleteMany({ where: { shift_id: { in: [day.shift_id, night.shift_id] } } });
    }
  });

  it('processId 를 주면 그 공정 유형에 쓰는 교대로 센다 — 유형 교대가 있으면 그것만, 없으면 공통 교대 · 다른 공장 공정은 400 (사용자 결정 2026-12-16)', async () => {
    const time = (value: string) => new Date(`1970-01-01T${value}Z`);
    const shift = (code: string, start: string, end: string, processTypeCode: string | null) => prisma.shift.create({
      data: { plant_id: id.P, shift_code: code, shift_name: code, start_time: time(start), end_time: time(end), process_type_code: processTypeCode },
    });
    const process = (plantId: bigint, code: string, processTypeCode: string) => prisma.process.create({
      data: { plant_id: plantId, process_code: `${PREFIX}_${code}`, process_name: code, process_type_code: processTypeCode },
    });
    const common = await shift('PT-C', '08:00:00', '16:00:00', null);
    const assembly = await shift('PT-A', '06:00:00', '14:00:00', 'ASSEMBLY');
    const processes = [await process(id.P, 'ASM', 'ASSEMBLY'), await process(id.P, 'MCH', 'MACHINING'), await process(id.Q, 'QASM', 'ASSEMBLY')];
    try {
      const target = (processId?: bigint) => ({
        plantId: Number(id.P), from: '2027-03-01', to: '2027-03-01', capacity: { cycleTimeSec: 60, decimalScale: 0 },
        ...(processId === undefined ? {} : { processId: Number(processId) }),
      });
      const response = await resolve([target(processes[0].process_id), target(processes[1].process_id), target()]).expect(200);
      expect(resultValidator()(response.body)).toBe(true);
      const [own, fallback, all] = (response.body.items as { days: { capacityQty: number; shifts: { shiftId: number }[] }[] }[]).map((item) => item.days[0]);
      expect([own.capacityQty, own.shifts.map((item) => item.shiftId)]).toEqual([480, [Number(assembly.shift_id)]]);
      expect([fallback.capacityQty, fallback.shifts.map((item) => item.shiftId)]).toEqual([480, [Number(common.shift_id)]]);
      /* 공정을 안 주면 공장 교대 전부 — 06~16 합집합 10시간. */
      expect([all.capacityQty, all.shifts.map((item) => item.shiftId)]).toEqual([600, [Number(assembly.shift_id), Number(common.shift_id)]]);

      const rejected = await resolve([target(processes[2].process_id)]).expect(400);
      expect(rejected.body.errors.map((item: { field: string; code: string }) => [item.field, item.code])).toEqual([['targets[0].processId', 'INVALID']]);
    } finally {
      await prisma.shift.deleteMany({ where: { shift_id: { in: [common.shift_id, assembly.shift_id] } } });
      await prisma.process.deleteMany({ where: { process_id: { in: processes.map((item) => item.process_id) } } });
    }
  });

  it('공장 층 — 캘린더 날짜(평일 공휴일 HOLIDAY·부분 가동·토요일 특근 WORKING)가 정책보다 앞서고, 없는 날은 그날 유효한 정책의 요일이다', async () => {
    const response = await resolve([{ plantId: Number(id.P), from: '2027-03-01', to: '2027-03-13' }]).expect(200);
    expect(resultValidator()(response.body)).toBe(true);
    const days = new Map((response.body.items[0].days as Day[]).map((day) => [day.date, day]));
    expect(days.size).toBe(13);
    expect(days.get('2027-03-01')).toMatchObject({ statusCode: 'WORKING', sourceCode: 'WEEKLY_POLICY', weeklyWorkingDays: 5, workCalendarId: Number(id.CAL_PLANT) });
    expect(days.get('2027-03-02')).toMatchObject({ statusCode: 'HOLIDAY', sourceCode: 'PLANT_CALENDAR', reasonCode: 'PUBLIC_HOLIDAY', remarks: '공휴일', appliedProductionLineId: null });
    expect(days.get('2027-03-03')).toMatchObject({ statusCode: 'PARTIAL', sourceCode: 'PLANT_CALENDAR', startTime: '08:00:00', endTime: '12:00:00' });
    expect(days.get('2027-03-04')).toMatchObject({ statusCode: 'WORKING', sourceCode: 'WEEKLY_POLICY' });
    expect(days.get('2027-03-06')).toMatchObject({ statusCode: 'WORKING', sourceCode: 'PLANT_CALENDAR', reasonCode: 'MAKEUP_WORKING_DAY' });
    expect(days.get('2027-03-07')).toMatchObject({ statusCode: 'HOLIDAY', sourceCode: 'WEEKLY_POLICY', weeklyWorkingDays: 5 });
    // 03-08 부터 주 6일 — 토요일이 가동이다.
    expect(days.get('2027-03-13')).toMatchObject({ statusCode: 'WORKING', sourceCode: 'WEEKLY_POLICY', weeklyWorkingDays: 6 });
  });

  it('라인 캘린더에 날짜가 없으면 상위·공장 캘린더로 내려가지 않고 정책으로 본다', async () => {
    const days = await daysOf(id.P, id.CHILD, '2027-03-01', '2027-03-07');
    expect(days.get('2027-03-05')).toMatchObject({ statusCode: 'HOLIDAY', sourceCode: 'LINE_CALENDAR', workCalendarId: Number(id.CAL_CHILD), appliedProductionLineId: Number(id.CHILD) });
    expect(days.get('2027-03-02')).toMatchObject({ statusCode: 'WORKING', sourceCode: 'WEEKLY_POLICY', workCalendarId: Number(id.CAL_CHILD) });
    expect(days.get('2027-03-04')).toMatchObject({ statusCode: 'WORKING', sourceCode: 'WEEKLY_POLICY' });
  });

  it('자기 적용이 없는 라인은 상위 라인의 캘린더를 따른다', async () => {
    const days = await daysOf(id.P, id.SIBLING, '2027-03-01', '2027-03-07');
    expect(days.get('2027-03-04')).toMatchObject({ statusCode: 'HOLIDAY', sourceCode: 'PARENT_LINE_CALENDAR', workCalendarId: Number(id.CAL_PARENT), appliedProductionLineId: Number(id.PARENT) });
    expect(days.get('2027-03-02')).toMatchObject({ statusCode: 'WORKING', sourceCode: 'WEEKLY_POLICY' });
  });

  it('사용 중지된 캘린더의 날짜는 쓰지 않는다 — 공장 캘린더로 내려가지 않고 정책으로 본다', async () => {
    const days = await daysOf(id.P, id.OFF, '2027-03-01', '2027-03-02');
    expect(days.get('2027-03-01')).toMatchObject({ statusCode: 'WORKING', sourceCode: 'WEEKLY_POLICY', workCalendarId: Number(id.CAL_OFF) });
    expect(days.get('2027-03-02')).toMatchObject({ statusCode: 'WORKING', sourceCode: 'WEEKLY_POLICY' });
  });

  it('정책이 없는 공장 — 캘린더 날짜는 적용하고, 나머지는 요일로 빼지 않고 판정 불가다', async () => {
    const days = await daysOf(id.Q, null, '2027-03-01', '2027-03-07');
    expect(days.get('2027-03-02')).toMatchObject({ statusCode: 'HOLIDAY', sourceCode: 'PLANT_CALENDAR' });
    for (const date of ['2027-03-01', '2027-03-06', '2027-03-07']) {
      expect(days.get(date)).toMatchObject({ statusCode: 'UNDETERMINED', sourceCode: 'NOT_CONFIGURED', weeklyWorkingDays: null });
    }
  });

  it('적용 시작일 전 날짜는 그 적용을 쓰지 않는다', async () => {
    const days = await daysOf(id.Q, id.Q_LINE, '2026-12-31', '2026-12-31');
    expect(days.get('2026-12-31')).toMatchObject({ statusCode: 'UNDETERMINED', sourceCode: 'NOT_CONFIGURED', workCalendarId: null });
  });

  it('여러 묶음을 요청 순서대로 낸다', async () => {
    const response = await resolve([
      { plantId: Number(id.Q), from: '2027-03-02', to: '2027-03-02' },
      { plantId: Number(id.P), productionLineId: Number(id.CHILD), from: '2027-03-05', to: '2027-03-06' },
    ]).expect(200);
    expect(response.body.items.map((item: { plantId: number; days: Day[] }) => [item.plantId, item.days.map((day) => day.statusCode)])).toEqual([
      [Number(id.Q), ['HOLIDAY']],
      [Number(id.P), ['HOLIDAY', 'HOLIDAY']],
    ]);
  });

  it('기간 거꾸로·92일 초과·없는 공장·다른 공장 라인은 400, 51 묶음은 400', async () => {
    const fields = async (targets: object[]) => ((await resolve(targets).expect(400)).body.errors as { field?: string; code: string }[]).map((error) => [error.field, error.code]);
    expect(await fields([{ plantId: Number(id.P), from: '2027-03-02', to: '2027-03-01' }])).toEqual([['targets[0].to', 'RANGE']]);
    expect(await fields([{ plantId: Number(id.P), from: '2027-01-01', to: '2027-04-03' }])).toEqual([['targets[0].to', 'RANGE']]);
    expect(await daysOf(id.P, null, '2027-01-01', '2027-04-02').then((days) => days.size)).toBe(92);
    expect(await fields([{ plantId: 999999999, from: '2027-03-01', to: '2027-03-01' }])).toEqual([['targets[0].plantId', 'INVALID']]);
    expect(await fields([{ plantId: Number(id.P), productionLineId: Number(id.Q_LINE), from: '2027-03-01', to: '2027-03-01' }])).toEqual([['targets[0].productionLineId', 'INVALID']]);
    const many = Array.from({ length: 51 }, () => ({ plantId: Number(id.P), from: '2027-03-01', to: '2027-03-01' }));
    await resolve(many).expect(400);
  });

  it('데이터 범위 밖 공장은 403 PERMISSION_DENIED — 없는 공장(400)이 먼저다', async () => {
    const outside = await resolve([
      { plantId: Number(id.Q), from: '2027-03-01', to: '2027-03-01' },
      { plantId: Number(id.P), from: '2027-03-01', to: '2027-03-01' },
    ], scopedCookie).expect(403);
    expect(outside.body.errors).toEqual([expect.objectContaining({ scope: 'field', field: 'targets[1].plantId', code: 'PERMISSION_DENIED' })]);
    await resolve([{ plantId: Number(id.Q), from: '2027-03-01', to: '2027-03-01' }], scopedCookie).expect(200);
    const missing = await resolve([
      { plantId: Number(id.P), from: '2027-03-01', to: '2027-03-01' },
      { plantId: 999999999, from: '2027-03-01', to: '2027-03-01' },
    ], scopedCookie).expect(400);
    expect(missing.body.errors).toEqual([expect.objectContaining({ field: 'targets[1].plantId', code: 'INVALID' })]);
  });

  it('계획 화면 권한이 없으면 403', async () => {
    await resolve([{ plantId: Number(id.P), from: '2027-03-01', to: '2027-03-01' }], deniedCookie).expect(403);
  });

  /** 자동 분배 교대 달력(사용자 2026-12-02) — 앞 칸과 품목이 다르면 퍼징, 기본 금형이 다르면 금형 교체를 뺀다(화면 몫). */
  describe('품목 전환 시간 · 기간 직전 계획', () => {
    const co: Record<string, bigint> = {};
    const capacity = { cycleTimeSec: 60, decimalScale: 0 };
    const target = (extra: object = {}) => ({ plantId: Number(id.P), productionLineId: Number(co.line), from: '2027-03-03', to: '2027-03-03', capacity, ...extra });

    beforeAll(async () => {
      const time = (value: string) => new Date(`1970-01-01T${value}Z`);
      const uom = (await prisma.uom.findUniqueOrThrow({ where: { uom_code: 'EA' } })).uom_id;
      const plant = await prisma.plant.findUniqueOrThrow({ where: { plant_id: id.P } });
      co.line = (await prisma.production_line.create({ data: { plant_id: id.P, line_code: `${PREFIX}_CO`, line_name: 'CO' } })).production_line_id;
      for (const key of ['IA', 'IB', 'IC', 'ID']) {
        co[key] = (await prisma.item.create({ data: { item_code: `${PREFIX}_${key}`, item_name: key, item_type_code: 'FINISHED', base_uom_id: uom } })).item_id;
      }
      const equipment = (code: string, lineId: bigint) => prisma.equipment.create({
        data: { plant_id: id.P, production_line_id: lineId, equipment_code: `${PREFIX}_${code}`, equipment_name: code, equipment_type_code: 'PRESS', status_code: 'IN_SERVICE' },
      });
      co.EQ = (await equipment('EQ', co.line)).equipment_id;
      co.EQ_OTHER = (await equipment('EQ2', id.OFF)).equipment_id;
      const mold = (code: string, extra: object = {}) => prisma.mold.create({ data: { plant_id: id.P, mold_code: `${PREFIX}_${code}`, mold_name: code, status_code: 'ACTIVE', tool_type_code: 'MOLD', ...extra } });
      // MA — 캐비티 4개 중 3개 사용(자동 분배 기준 수량의 기본값).
      co.MA = (await mold('MA', { cavity_count: 4, active_cavity_count: 3 })).mold_id;
      co.MB = (await mold('MB')).mold_id;
      const map = (itemId: bigint, equipmentId: bigint | null, moldId: bigint, extra: object) => prisma.item_resource_map.create({
        data: { plant_id: id.P, item_id: itemId, equipment_id: equipmentId, mold_id: moldId, ...extra },
      });
      // IA — 기본(우선순위 50)이 우선순위 10 보다 앞선다.
      await map(co.IA, co.EQ, co.MB, { priority_no: 10, mold_change_minutes: 30, purge_minutes: 10 });
      await map(co.IA, co.EQ, co.MA, { is_default: true, priority_no: 50, mold_change_minutes: 45, purge_minutes: 20 });
      // IB — 다른 라인 설비에만 걸려 있다. IC — 같은 금형 MA, 시간은 미등록.
      await map(co.IB, co.EQ_OTHER, co.MB, { is_default: true, purge_minutes: 5 });
      await map(co.IC, co.EQ, co.MA, {});
      // IC — 라인 설비의 연결이 있어 설비 없는 연결은 기본이고 우선순위가 앞서도 쓰이지 않는다.
      await map(co.IC, null, co.MB, { is_default: true, priority_no: 1, purge_minutes: 7 });
      // ID — 설비 없는 연결뿐이다. 다른 라인 설비의 연결은 우선순위가 앞서도 쓰이지 않는다.
      await map(co.ID, co.EQ_OTHER, co.MB, { priority_no: 1 });
      await map(co.ID, null, co.MB, { priority_no: 10 });
      await map(co.ID, null, co.MA, { is_default: true, priority_no: 50, mold_change_minutes: 15 });

      for (const [key, start, end] of [['D', '08:00:00', '20:00:00'], ['N', '20:00:00', '08:00:00']] as const) {
        co[key] = (await prisma.shift.create({
          data: { plant_id: id.P, shift_code: `${PREFIX}_${key}`, shift_name: key, start_time: time(start), end_time: time(end), crosses_midnight: end < start },
        })).shift_id;
      }
      co.process = (await prisma.process.create({ data: { plant_id: id.P, process_code: `${PREFIX}_P`, process_name: '사출', process_type_code: 'MACHINING' } })).process_id;
      co.routing = (await prisma.routing.create({ data: { item_id: co.IA, routing_code: `${PREFIX}_RT`, routing_version: 1, status_code: 'CONFIRMED' } })).routing_id;
      co.operation = (await prisma.routing_operation.create({ data: { routing_id: co.routing, operation_seq: 10, process_id: co.process, operation_name: '사출' } })).routing_operation_id;
      co.bom = (await prisma.bom.create({ data: {
        parent_item_id: co.IA, bom_code: `${PREFIX}_BOM`, bom_version: 1, status_code: 'CONFIRMED', effective_from: new Date('2026-01-01'), base_qty: 1, base_uom_id: uom,
      } })).bom_id;
      let seq = 0;
      const plan = async (itemId: bigint, planDate: string, shiftId: bigint, status: string, orderStatus = 'RECEIVED', lineSequenceNo: number | null = null) => {
        seq += 1;
        const order = await prisma.production_order.create({ data: {
          production_order_no: `${PREFIX}_PO${seq}`, business_unit_id: plant.business_unit_id as bigint, plant_id: id.P, item_id: itemId, order_qty: 100, uom_id: uom, status_code: orderStatus,
        } });
        return (await prisma.production_plan.create({ data: {
          production_order_id: order.production_order_id, plan_no: `${PREFIX}_PP${seq}`, plan_date: new Date(planDate), planned_qty: 100, uom_id: uom,
          bom_id: co.bom, routing_id: co.routing, planned_line_id: co.line, planned_shift_id: shiftId, status_code: status, line_sequence_no: lineSequenceNo,
        } })).production_plan_id;
      };
      // 03-01 은 주간 IB, 야간 IA — 같은 날은 늦은 교대가 마지막이다(야간을 먼저 만들어 계획 id 순과 갈리게 한다).
      // 야간 안에서는 만드는 순서가 가장 늦은 IA 가 마지막이다 — 이것도 계획 id 순과 갈린다.
      await plan(co.IA, '2027-03-01', co.N, 'DRAFT', 'RECEIVED', 2);
      await plan(co.IC, '2027-03-01', co.N, 'DRAFT', 'RECEIVED', 1);
      await plan(co.IB, '2027-03-01', co.D, 'DRAFT');
      // 03-02 — W/O 가 모두 취소된 확정 계획과 취소된 ERP W/O 의 계획은 살아 있지 않다.
      const cancelledPlan = await plan(co.IC, '2027-03-02', co.D, 'CONFIRMED');
      await prisma.work_order.create({ data: {
        work_order_no: `${PREFIX}_WO1`, production_plan_id: cancelledPlan, routing_operation_id: co.operation, item_id: co.IC, order_qty: 100, uom_id: uom, status_code: 'CANCELLED',
      } });
      await plan(co.IB, '2027-03-02', co.N, 'DRAFT', 'CANCELLED');
      // 03-03 은 기간 첫날 — 직전이 아니다.
      await plan(co.IC, '2027-03-03', co.D, 'DRAFT');
    });

    afterAll(async () => {
      const plans = { production_order: { production_order_no: { startsWith: PREFIX } } };
      await prisma.work_order.deleteMany({ where: { work_order_no: { startsWith: PREFIX } } });
      await prisma.production_plan.deleteMany({ where: plans });
      await prisma.production_order.deleteMany({ where: { production_order_no: { startsWith: PREFIX } } });
      await prisma.bom.deleteMany({ where: { bom_id: co.bom } });
      await prisma.routing_operation.deleteMany({ where: { routing_id: co.routing } });
      await prisma.routing.deleteMany({ where: { routing_id: co.routing } });
      await prisma.process.deleteMany({ where: { process_id: co.process } });
      await prisma.shift.deleteMany({ where: { shift_id: { in: [co.D, co.N].filter(Boolean) } } });
      await prisma.item_resource_map.deleteMany({ where: { item_id: { in: [co.IA, co.IB, co.IC, co.ID] } } });
      await prisma.mold.deleteMany({ where: { mold_id: { in: [co.MA, co.MB] } } });
      await prisma.equipment.deleteMany({ where: { equipment_id: { in: [co.EQ, co.EQ_OTHER] } } });
      await prisma.item.deleteMany({ where: { item_id: { in: [co.IA, co.IB, co.IC, co.ID] } } });
      await prisma.production_line.deleteMany({ where: { production_line_id: co.line } });
    });

    it('itemIds 마다 그 라인 설비의 연결에서 기본 금형·전환 시간(초)을 낸다 — 기본이 먼저, 다른 라인 설비뿐이면 금형이 없다', async () => {
      const response = await resolve([target({ itemIds: [Number(co.IA), Number(co.IB), Number(co.IC)] })]).expect(200);
      expect(resultValidator()(response.body)).toBe(true);
      expect(response.body.items[0].changeovers).toEqual([
        { itemId: Number(co.IA), moldId: Number(co.MA), cavityCount: 4, activeCavityCount: 3, moldChangeSeconds: 2700, purgeSeconds: 1200 },
        { itemId: Number(co.IB), moldId: null, cavityCount: null, activeCavityCount: null, moldChangeSeconds: 0, purgeSeconds: 0 },
        { itemId: Number(co.IC), moldId: Number(co.MA), cavityCount: 4, activeCavityCount: 3, moldChangeSeconds: 3600, purgeSeconds: 3600 },
      ]);
    });

    it('그 라인 설비의 연결이 없으면 설비를 비운 연결의 기본 금형을 낸다 — 라인 설비의 연결이 있으면 그것이 먼저다 (사용자 2026-12-16)', async () => {
      const response = await resolve([target({ itemIds: [Number(co.ID), Number(co.IC)] })]).expect(200);
      expect(resultValidator()(response.body)).toBe(true);
      expect(response.body.items[0].changeovers).toEqual([
        { itemId: Number(co.ID), moldId: Number(co.MA), cavityCount: 4, activeCavityCount: 3, moldChangeSeconds: 900, purgeSeconds: 3600 },
        { itemId: Number(co.IC), moldId: Number(co.MA), cavityCount: 4, activeCavityCount: 3, moldChangeSeconds: 3600, purgeSeconds: 3600 },
      ]);
    });

    it('금형 연결이 없어도 그 공장의 확정 Routing 에 금형 공정이 있으면 교체·퍼징을 60분씩 낸다 — 작성중 Routing 은 보지 않는다(사용자 2026-12-29)', async () => {
      const routing = await prisma.routing.create({ data: { item_id: co.IB, routing_code: `${PREFIX}_RT_B`, routing_version: 1, status_code: 'DRAFT' } });
      const operation = await prisma.routing_operation.create({
        data: { routing_id: routing.routing_id, operation_seq: 10, process_id: co.process, operation_name: '사출', mold_required: true },
      });
      try {
        const setup = async () => {
          const [changeover] = (await resolve([target({ itemIds: [Number(co.IB)] })]).expect(200)).body.items[0].changeovers;
          return [changeover.moldId, changeover.moldChangeSeconds, changeover.purgeSeconds];
        };
        expect(await setup()).toEqual([null, 0, 0]);
        await prisma.routing.update({ where: { routing_id: routing.routing_id }, data: { status_code: 'CONFIRMED' } });
        expect(await setup()).toEqual([null, 3600, 3600]);
        // 같은 품목을 다른 공장이 금형으로 만드는 것은 이 공장의 준비 시간이 아니다.
        const elsewhere = await prisma.plant.findFirstOrThrow({ where: { plant_id: { not: id.P } } });
        await prisma.process.update({ where: { process_id: co.process }, data: { plant_id: elsewhere.plant_id } });
        const seenFromHere = await setup().finally(() => prisma.process.update({ where: { process_id: co.process }, data: { plant_id: id.P } }));
        expect(seenFromHere).toEqual([null, 0, 0]);
        await prisma.routing_operation.update({ where: { routing_operation_id: operation.routing_operation_id }, data: { mes_managed: false } });
        expect(await setup()).toEqual([null, 0, 0]);
      } finally {
        await prisma.routing_operation.delete({ where: { routing_operation_id: operation.routing_operation_id } });
        await prisma.routing.delete({ where: { routing_id: routing.routing_id } });
      }
    });

    it('라인의 예상 중단 비율은 최대 수량에서만 빼고 가동 시간은 그대로 둔다 — 비율은 따로 낸다(사용자 2026-12-29)', async () => {
      const read = async () => {
        const response = await resolve([target(), { ...target(), productionLineId: null }]).expect(200);
        expect(resultValidator()(response.body)).toBe(true);
        return response.body.items as { expectedStopPct?: number; days: { capacityQty: number; shifts: { shiftId: number; availableSeconds: number; capacityQty: number }[] }[] }[];
      };
      const [before] = await read();
      await prisma.production_line.update({ where: { production_line_id: co.line }, data: { expected_stop_pct: 12.5 } });
      try {
        const [line, plantOnly] = await read();
        expect([before.expectedStopPct, line.expectedStopPct]).toEqual([0, 12.5]);
        expect(plantOnly).not.toHaveProperty('expectedStopPct');
        expect(plantOnly.days[0].capacityQty).toBe(before.days[0].capacityQty);
        expect(line.days[0].capacityQty).toBe(Math.floor(before.days[0].capacityQty * 0.875));
        expect(line.days[0].shifts).toEqual(before.days[0].shifts.map((shift) => ({ ...shift, capacityQty: Math.floor(shift.capacityQty * 0.875) })));
      } finally {
        await prisma.production_line.update({ where: { production_line_id: co.line }, data: { expected_stop_pct: null } });
      }
    });

    it('lastPlanBefore 는 기간 직전 그 라인의 살아 있는 마지막 계획 — 같은 날은 늦은 교대, 같은 교대는 늦은 순서, 취소된 계획은 건너뛴다', async () => {
      const response = await resolve([target(), { ...target(), productionLineId: Number(id.OFF) }, { ...target(), capacity: undefined }]).expect(200);
      expect(resultValidator()(response.body)).toBe(true);
      expect(response.body.items[0].lastPlanBefore).toEqual({ planDate: '2027-03-01', shiftId: Number(co.N), itemId: Number(co.IA), moldId: Number(co.MA) });
      expect(response.body.items[1].lastPlanBefore).toBeNull();
      expect(response.body.items[2]).not.toHaveProperty('lastPlanBefore');
    });

    it('itemIds 는 라인과 capacity 를 함께 보낼 때만 받고, 없는 품목은 400 이다', async () => {
      const fields = async (targets: object[]) => (await resolve(targets).expect(400)).body.errors.map((error: { field: string; code: string }) => [error.field, error.code]);
      expect(await fields([{ ...target({ itemIds: [Number(co.IA)] }), capacity: undefined }])).toEqual([['targets[0].itemIds', 'INVALID']]);
      expect(await fields([{ ...target({ itemIds: [Number(co.IA)] }), productionLineId: null }])).toEqual([['targets[0].itemIds', 'INVALID']]);
      expect(await fields([target({ itemIds: [Number(co.IA), 999999999] })])).toEqual([['targets[0].itemIds[1]', 'INVALID']]);
    });
  });
});
