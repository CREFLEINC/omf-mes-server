/**
 * 교대 관리(W-06-26 · omf-all-around#318) — 등록·상세·수정·사용 중지·재사용을 실 DB 로 본다.
 * 유일 제약(공장·코드), 자정 넘김, 같은 시각 거절, 공장 데이터 범위, 낙관적 잠금, 기존 조회와의 호환, 휴식(사용자 2026-12-02).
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

const PREFIX = `SHF${randomUUID().slice(0, 6)}`;
const PATH = '/api/mdm/shifts';
const HANOI = 'Asia/Ho_Chi_Minh';

const contract = JSON.parse(readFileSync(join(__dirname, '../contracts/mdm-기준정보.json'), 'utf8')) as object;
const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
for (const format of ['int64', 'int32', 'double', 'float', 'binary', 'password']) ajv.addFormat(format, true);
ajv.addSchema(contract, 'https://omf-mes.invalid/contract');
function validator(path: string, method: string, status: number): ValidateFunction {
  const pointer = `/paths/${path.replace(/~/g, '~0').replace(/\//g, '~1')}/${method}/responses/${status}/content/application~1json/schema`;
  return ajv.compile({ $ref: `https://omf-mes.invalid/contract#${pointer}` });
}

describe('교대 관리 W-06-26 (e2e · omf-all-around#318)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const ids: Record<string, bigint> = {};
  const cookies: Record<string, string> = {};

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);

    const entity = await prisma.legal_entity.create({
      data: { legal_entity_code: `${PREFIX}-LE`, legal_entity_name: '교대법인', country_code: 'VN', timezone_code: HANOI },
    });
    ids.entity = entity.legal_entity_id;
    for (const key of ['P1', 'P2', 'P3', 'P4']) {
      const plant = await prisma.plant.create({
        data: { legal_entity_id: entity.legal_entity_id, plant_code: `${PREFIX}-${key}`, plant_name: `교대${key}`, timezone_code: HANOI },
      });
      ids[key] = plant.plant_id;
    }
    cookies.manager = await userWith('manager', ['W-06-26']);
    cookies.scoped = await userWith('scoped', ['W-06-26'], ids.P1);
    cookies.none = await userWith('none', []);
  });

  afterAll(async () => {
    const plants = { in: [ids.P1, ids.P2, ids.P3, ids.P4] };
    await prisma.shift.deleteMany({ where: { plant_id: plants } });
    await prisma.terminal_process.deleteMany({ where: { terminal: { plant_id: plants } } });
    await prisma.terminal.deleteMany({ where: { plant_id: plants } });
    await prisma.process.deleteMany({ where: { plant_id: plants } });
    const users = { app_user: { login_id: { startsWith: PREFIX } } };
    await prisma.idempotency_record.deleteMany({ where: users });
    await prisma.user_data_scope.deleteMany({ where: users });
    await prisma.user_role.deleteMany({ where: users });
    await prisma.role_permission.deleteMany({ where: { role: { role_code: { startsWith: PREFIX } } } });
    await prisma.role.deleteMany({ where: { role_code: { startsWith: PREFIX } } });
    await prisma.app_user.deleteMany({ where: { login_id: { startsWith: PREFIX } } });
    await prisma.plant.deleteMany({ where: { plant_id: plants } });
    await prisma.legal_entity.deleteMany({ where: { legal_entity_id: ids.entity } });
    await app.close();
  });

  async function userWith(key: string, permissions: string[], plantId?: bigint): Promise<string> {
    const user = await prisma.app_user.create({ data: { login_id: `${PREFIX}-${key}`, user_name: `교대 ${key}`, status_code: 'EMPLOYED' } });
    const role = await prisma.role.create({ data: { role_code: `${PREFIX}-${key}`, role_name: key } });
    for (const permission of permissions) await prisma.role_permission.create({ data: { role_id: role.role_id, permission_code: permission } });
    await prisma.user_role.create({ data: { app_user_id: user.app_user_id, role_id: role.role_id } });
    if (plantId !== undefined) await prisma.user_data_scope.create({ data: { app_user_id: user.app_user_id, plant_id: plantId } });
    return `${SESSION_COOKIE}=${app.get(JwtService).sign({ sub: Number(user.app_user_id), typ: 'session' })}`;
  }

  const send = (method: 'post' | 'put', path: string, body?: object, headers: Record<string, string> = {}, as = cookies.manager) => {
    let call = request(app.getHttpServer())[method](path).set('Cookie', as).set('Idempotency-Key', randomUUID());
    for (const [name, value] of Object.entries(headers)) call = call.set(name, value);
    return call.send(body);
  };
  const detail = (shiftId: number) => request(app.getHttpServer()).get(`${PATH}/${shiftId}`).set('Cookie', cookies.manager);
  const create = (overrides: object = {}, as = cookies.manager) =>
    send('post', PATH, { plantId: Number(ids.P1), shiftCode: 'N', shiftName: '야간', startTime: '20:00:00', endTime: '08:00:00', ...overrides }, {}, as);

  let night: number;

  it('등록 — 자정 넘김은 서버가 시각으로 정하고 계약 모양으로 돌려준다', async () => {
    const created = await create().expect(201);
    expect(validator('/mdm/shifts', 'post', 201)(created.body)).toBe(true);
    expect(created.body).toMatchObject({ plantId: Number(ids.P1), shiftCode: 'N', startTime: '20:00:00', endTime: '08:00:00', crossesMidnight: true, isActive: true });
    night = created.body.shiftId;
    const day = await create({ shiftCode: 'D', shiftName: '주간', startTime: '08:00:00', endTime: '20:00:00' }).expect(201);
    expect(day.body.crossesMidnight).toBe(false);
  });

  it('같은 공장 같은 코드는 400 UNIQUE_VIOLATION, 다른 공장은 된다', async () => {
    const duplicate = await create({ shiftName: '중복' }).expect(400);
    expect(duplicate.body.errors[0]).toMatchObject({ code: 'UNIQUE_VIOLATION' });
    await create({ plantId: Number(ids.P2), startTime: '08:00:00', endTime: '12:00:00' }).expect(201);
  });

  it('시작과 종료가 같은 시각이면 등록·수정 모두 400 이다', async () => {
    const rejected = await create({ shiftCode: 'EQ', startTime: '08:00:00', endTime: '08:00:00' }).expect(400);
    expect(rejected.body.errors[0]).toMatchObject({ field: 'endTime', code: 'INVALID' });
    const current = await detail(night).expect(200);
    await send('put', `${PATH}/${night}`, { shiftName: '야간', startTime: '20:00:00', endTime: '20:00:00' }, { 'If-Match': current.headers.etag }).expect(400);
  });

  it('권한이 없으면 403, 데이터 범위 밖 공장이면 403 이다', async () => {
    await create({ shiftCode: 'X1' }, cookies.none).expect(403);
    await create({ plantId: Number(ids.P2), shiftCode: 'X2' }, cookies.scoped).expect(403);
    await create({ shiftCode: 'X3', processTypeCode: 'PACKAGING' }, cookies.scoped).expect(201);
  });

  it('수정 — ETag 로 잠그고, 낡은 ETag 는 409 다', async () => {
    const current = await detail(night).expect(200);
    expect(validator('/mdm/shifts/{shiftId}', 'get', 200)(current.body)).toBe(true);
    expect(current.body.editability).toMatchObject({ codeEditable: true, referenceCount: 0 });
    const updated = await send('put', `${PATH}/${night}`, { shiftName: '야간조', startTime: '21:00:00', endTime: '07:00:00' }, { 'If-Match': current.headers.etag }).expect(200);
    expect(updated.body).toMatchObject({ shiftName: '야간조', crossesMidnight: true });
    await send('put', `${PATH}/${night}`, { shiftName: '낡음', startTime: '21:00:00', endTime: '07:00:00' }, { 'If-Match': current.headers.etag }).expect(409);
  });

  it('사용 중지하면 기본 조회에서 빠지고, 재사용하면 다시 나온다', async () => {
    const codes = async (query: object) =>
      (await request(app.getHttpServer()).get(PATH).query({ plantId: Number(ids.P1), ...query }).set('Cookie', cookies.manager).expect(200)).body.items.map(
        (shift: { shiftCode: string }) => shift.shiftCode,
      );
    let current = await detail(night).expect(200);
    const off = await send('post', `${PATH}/${night}:deactivate`, undefined, { 'If-Match': current.headers.etag }).expect(200);
    expect(off.body.isActive).toBe(false);
    expect(await codes({})).not.toContain('N');
    expect(await codes({ includeInactive: true })).toContain('N');
    /* 중지한 교대의 코드로 새로 등록할 수 없다 — 재사용이 되살리는 길이다. */
    await create({ shiftName: '새 야간' }).expect(400);

    current = await detail(night).expect(200);
    await send('post', `${PATH}/${night}:activate`, undefined, { 'If-Match': current.headers.etag }, cookies.none).expect(403);
    const on = await send('post', `${PATH}/${night}:activate`, undefined, { 'If-Match': current.headers.etag }).expect(200);
    expect(on.body.isActive).toBe(true);
    expect(await codes({})).toContain('N');
    await send('post', `${PATH}/${night}:activate`, undefined, { 'If-Match': current.headers.etag }).expect(409);
  });

  it('휴식 — 등록에 싣고 상세·목록이 교대 시작에 가까운 것부터 돌려준다 · 수정에서 생략하면 유지, [] 면 지운다', async () => {
    const breaks = [
      { breakName: '휴식', startTime: '02:00:00', endTime: '02:10:00' },
      { breakName: '야식', startTime: '23:30:00', endTime: '00:30:00' },
    ];
    /* 교대 밖 휴식이 있으면 교대도 만들지 않는다. */
    const outside = await create({ plantId: Number(ids.P2), shiftCode: 'BR', breaks: [...breaks, { breakName: '밖', startTime: '08:00:00', endTime: '08:30:00' }] }).expect(400);
    expect(outside.body.errors[0]).toMatchObject({ field: 'breaks[2].startTime', code: 'RANGE' });

    const created = await create({ plantId: Number(ids.P2), shiftCode: 'BR', breaks }).expect(201);
    const order = ['23:30:00', '02:00:00'];
    expect(created.body.breaks.map((item: { startTime: string }) => item.startTime)).toEqual(order);
    const listed = await request(app.getHttpServer()).get(PATH).query({ plantId: Number(ids.P2), q: 'BR' }).set('Cookie', cookies.manager).expect(200);
    expect(validator('/mdm/shifts', 'get', 200)(listed.body)).toBe(true);
    expect(listed.body.items[0].breaks).toEqual([breaks[1], breaks[0]]);

    let current = await detail(created.body.shiftId).expect(200);
    const kept = await send('put', `${PATH}/${created.body.shiftId}`, { shiftName: '야간 휴식', startTime: '20:00:00', endTime: '08:00:00' }, { 'If-Match': current.headers.etag }).expect(200);
    expect(kept.body.breaks.map((item: { startTime: string }) => item.startTime)).toEqual(order);
    current = await detail(created.body.shiftId).expect(200);
    const cleared = await send('put', `${PATH}/${created.body.shiftId}`, { shiftName: '야간 휴식', startTime: '20:00:00', endTime: '08:00:00', breaks: [] }, { 'If-Match': current.headers.etag }).expect(200);
    expect(cleared.body.breaks).toEqual([]);
  });

  it('범위 밖 공장의 교대는 중지·재사용할 수 없다', async () => {
    const other = (await create({ plantId: Number(ids.P2), shiftCode: 'O', startTime: '12:00:00', endTime: '16:00:00' }).expect(201)).body.shiftId;
    const current = await detail(other).expect(200);
    await send('post', `${PATH}/${other}:deactivate`, undefined, { 'If-Match': current.headers.etag }, cookies.scoped).expect(403);
    await send('post', `${PATH}/${other}:activate`, undefined, { 'If-Match': current.headers.etag }, cookies.scoped).expect(403);
  });

  it('POP 단말은 자기 공장의 사용 중인 교대만 읽는다 — 공장을 안 보내도 되고, 중지된 교대는 달라고 해도 안 나온다', async () => {
    const shift = (plantId: bigint, code: string, active = true) => prisma.shift.create({ data: {
      plant_id: plantId, shift_code: code, shift_name: code, is_active: active,
      start_time: new Date('1970-01-01T06:00:00Z'), end_time: new Date('1970-01-01T14:00:00Z'),
    } });
    await shift(ids.P1, 'POP-ON');
    await shift(ids.P1, 'POP-OFF', false);
    await shift(ids.P2, 'POP-P2');
    const terminal = await prisma.terminal.create({ data: {
      terminal_code: `${PREFIX}-POP`, plant_id: ids.P1, terminal_type_code: 'POP', status_code: 'RUNNING',
    } });
    const token = app.get(JwtService).sign({
      sub: Number(terminal.terminal_id), typ: 'terminal', tv: terminal.token_version,
      terminalCode: terminal.terminal_code, plantId: Number(ids.P1),
    });
    const list = (query: object) => request(app.getHttpServer()).get(PATH).query(query).set('Authorization', `Bearer ${token}`);

    const response = await list({ includeInactive: true, size: 100 }).expect(200);
    const items = response.body.items as { shiftCode: string; plantId: number; isActive: boolean }[];
    expect(items.filter((item) => item.plantId !== Number(ids.P1) || !item.isActive)).toEqual([]);
    expect(items.filter((item) => item.shiftCode.startsWith('POP-'))).toMatchObject([{ shiftCode: 'POP-ON', startTime: '06:00:00' }]);
    await list({ plantId: Number(ids.P2) }).expect(401);
  });

  describe('공정 유형 (사용자 결정 2026-12-16)', () => {
    const inP3 = (overrides: object) => create({ plantId: Number(ids.P3), ...overrides });
    const put = async (shiftId: number, body: object, status: number) => {
      const current = await detail(shiftId).expect(200);
      return send('put', `${PATH}/${shiftId}`, body, { 'If-Match': current.headers.etag }).expect(status);
    };

    it('등록·상세·목록이 싣고, 없는 코드는 400 processTypeCode · 수정에서 생략하면 유지, null 이면 공통', async () => {
      const common = await inP3({ shiftCode: 'C-D', startTime: '08:00:00', endTime: '20:00:00' }).expect(201);
      expect(common.body.processTypeCode).toBeNull();
      const typed = await inP3({ shiftCode: 'M-D', startTime: '07:30:00', endTime: '19:30:00', processTypeCode: 'MACHINING' }).expect(201);
      expect(validator('/mdm/shifts', 'post', 201)(typed.body)).toBe(true);
      expect(typed.body.processTypeCode).toBe('MACHINING');
      expect((await detail(typed.body.shiftId).expect(200)).body.shift.processTypeCode).toBe('MACHINING');

      const unknown = await inP3({ shiftCode: 'BAD', startTime: '07:30:00', endTime: '19:30:00', processTypeCode: 'NOPE' }).expect(400);
      expect(unknown.body.errors[0]).toMatchObject({ field: 'processTypeCode', code: 'INVALID' });

      const kept = await put(typed.body.shiftId, { shiftName: '사출 주간', startTime: '07:30:00', endTime: '19:30:00' }, 200);
      expect(kept.body.processTypeCode).toBe('MACHINING');
      /* 공통으로 바꾸면 공통 주간(08~20)과 겹친다 — 겹침 검사가 바뀐 유형으로 본다. */
      const clash = await put(typed.body.shiftId, { shiftName: '사출 주간', startTime: '07:30:00', endTime: '19:30:00', processTypeCode: null }, 400);
      expect(clash.body.errors[0]).toMatchObject({ field: 'startTime', code: 'INVALID' });
      const cleared = await put(typed.body.shiftId, { shiftName: '사출 새벽', startTime: '04:00:00', endTime: '08:00:00', processTypeCode: null }, 200);
      expect(cleared.body.processTypeCode).toBeNull();
      await put(typed.body.shiftId, { shiftName: '사출 주간', startTime: '07:30:00', endTime: '19:30:00', processTypeCode: 'MACHINING' }, 200);
    });

    it('같은 유형끼리 겹치면 400 startTime — 공통과 유형은 겹쳐도 되고, 맞닿기만 하면 겹침이 아니다 · 자정을 넘는 교대도 본다', async () => {
      const night = await inP3({ shiftCode: 'M-N', startTime: '19:30:00', endTime: '07:30:00', processTypeCode: 'MACHINING' }).expect(201);
      const overlap = await inP3({ shiftCode: 'M-X', startTime: '06:00:00', endTime: '07:00:00', processTypeCode: 'MACHINING' }).expect(400);
      expect(overlap.body.errors[0]).toMatchObject({ field: 'startTime', code: 'INVALID' });
      expect(overlap.body.errors[0].message).toContain('M-N');
      /* 공통끼리도 겹치면 안 된다 — C-D(08~20) 와 겹친다. */
      await inP3({ shiftCode: 'C-X', startTime: '19:00:00', endTime: '21:00:00' }).expect(400);
      await inP3({ shiftCode: 'C-N', startTime: '20:00:00', endTime: '08:00:00' }).expect(201);
      await inP3({ shiftCode: 'A-D', startTime: '08:00:00', endTime: '17:00:00', processTypeCode: 'ASSEMBLY' }).expect(201);

      /* 사용 중지한 교대는 겹쳐도 되지만, 되살리면 다시 본다. */
      let current = await detail(night.body.shiftId).expect(200);
      await send('post', `${PATH}/${night.body.shiftId}:deactivate`, undefined, { 'If-Match': current.headers.etag }).expect(200);
      const late = await inP3({ shiftCode: 'M-L', startTime: '20:00:00', endTime: '23:00:00', processTypeCode: 'MACHINING' }).expect(201);
      current = await detail(night.body.shiftId).expect(200);
      const revived = await send('post', `${PATH}/${night.body.shiftId}:activate`, undefined, { 'If-Match': current.headers.etag }).expect(400);
      expect(revived.body.errors[0]).toMatchObject({ field: 'startTime', code: 'INVALID' });
      expect((await detail(night.body.shiftId).expect(200)).body.shift.isActive).toBe(false);
      expect(late.body.isActive).toBe(true);
    });

    it('목록 processTypeCode — 그 유형 교대가 있는 공장은 그것만, 없는 공장은 공통 교대만 · 중지된 유형 교대는 없는 것으로 본다', async () => {
      await create({ plantId: Number(ids.P4), shiftCode: 'C-D', startTime: '08:00:00', endTime: '20:00:00' }).expect(201);
      const offAssembly = await create({ plantId: Number(ids.P4), shiftCode: 'A-OFF', startTime: '08:00:00', endTime: '17:00:00', processTypeCode: 'ASSEMBLY' }).expect(201);
      const current = await detail(offAssembly.body.shiftId).expect(200);
      await send('post', `${PATH}/${offAssembly.body.shiftId}:deactivate`, undefined, { 'If-Match': current.headers.etag }).expect(200);

      const codes = async (plantId: bigint, processTypeCode: string) => {
        const response = await request(app.getHttpServer()).get(PATH).query({ plantId: Number(plantId), processTypeCode, size: 100 }).set('Cookie', cookies.manager).expect(200);
        expect(validator('/mdm/shifts', 'get', 200)(response.body)).toBe(true);
        return (response.body.items as { shiftCode: string }[]).map((item) => item.shiftCode).sort();
      };
      expect(await codes(ids.P3, 'MACHINING')).toEqual(['M-D', 'M-L']);
      expect(await codes(ids.P3, 'ASSEMBLY')).toEqual(['A-D']);
      expect(await codes(ids.P3, 'INSPECTION')).toEqual(['C-D', 'C-N']);
      expect(await codes(ids.P4, 'ASSEMBLY')).toEqual(['C-D']);
    });

    it('POP 은 단말 공정들의 유형에 쓰는 교대만 읽는다 — 보낸 processTypeCode 는 무시하고, 공정 없는 단말은 공장 교대 전부', async () => {
      const process = await prisma.process.create({ data: { plant_id: ids.P3, process_code: `${PREFIX}-MC`, process_name: '사출', process_type_code: 'MACHINING' } });
      const pop = async (code: string) => {
        const terminal = await prisma.terminal.create({ data: { terminal_code: `${PREFIX}-${code}`, plant_id: ids.P3, terminal_type_code: 'POP', status_code: 'RUNNING' } });
        const token = app.get(JwtService).sign({
          sub: Number(terminal.terminal_id), typ: 'terminal', tv: terminal.token_version, terminalCode: terminal.terminal_code, plantId: Number(ids.P3),
        });
        return { terminalId: terminal.terminal_id, token };
      };
      const molding = await pop('POP-MC');
      await prisma.terminal_process.create({ data: { terminal_id: molding.terminalId, process_id: process.process_id } });
      const bare = await pop('POP-ALL');
      const codes = async (token: string, query: object = {}) =>
        ((await request(app.getHttpServer()).get(PATH).query({ size: 100, ...query }).set('Authorization', `Bearer ${token}`).expect(200)).body.items as { shiftCode: string }[])
          .map((item) => item.shiftCode).sort();

      expect(await codes(molding.token)).toEqual(['M-D', 'M-L']);
      expect(await codes(molding.token, { processTypeCode: 'ASSEMBLY' })).toEqual(['M-D', 'M-L']);
      expect(await codes(bare.token, { processTypeCode: 'ASSEMBLY' })).toEqual(['A-D', 'C-D', 'C-N', 'M-D', 'M-L']);
    });
  });
});
