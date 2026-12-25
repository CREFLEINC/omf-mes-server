/**
 * 단말 창고(W-CO-06 · omf-all-around#190 · 장부 P-136) — 같은 공장의 사용 중인 창고만, 비울 수 있다.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { SESSION_COOKIE } from '../src/auth/session-cookie';
import { PrismaService } from '../src/prisma/prisma.service';

const PREFIX = `E2EHOTW${randomUUID().slice(0, 6)}`;
const PATH = '/api/mdm/terminals';

describe('단말 창고 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let cookie: string;
  const ids: Record<string, bigint> = {};
  const roleIds: bigint[] = [];
  const userIds: bigint[] = [];

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);

    const base = await prisma.plant.findFirstOrThrow({ orderBy: { plant_id: 'asc' } });
    const unit = await prisma.business_unit.findFirstOrThrow({ orderBy: { business_unit_id: 'asc' } });
    for (const key of ['plant1', 'plant2']) {
      ids[key] = (
        await prisma.plant.create({
          data: { plant_code: `${PREFIX}-${key}`, plant_name: `${PREFIX} ${key}`, legal_entity_id: base.legal_entity_id, business_unit_id: unit.business_unit_id, timezone_code: 'Asia/Ho_Chi_Minh' },
        })
      ).plant_id;
    }
    for (const [key, plant, active] of [['whA', ids.plant1, true], ['whB', ids.plant1, true], ['whC', ids.plant1, true], ['whD', ids.plant1, true], ['whOff', ids.plant1, false], ['whOther', ids.plant2, true]] as const) {
      ids[key] = (
        await prisma.warehouse.create({
          data: {
            plant_id: plant,
            business_unit_id: unit.business_unit_id,
            warehouse_code: `${PREFIX}-${key}`,
            warehouse_name: `${PREFIX} ${key}`,
            warehouse_type_code: 'MATERIAL',
            management_level_code: 'WAREHOUSE',
            is_active: active,
          },
        })
      ).warehouse_id;
    }
    const user = await prisma.app_user.create({ data: { login_id: `${PREFIX}_A`, user_name: `${PREFIX} A`, status_code: 'EMPLOYED' } });
    userIds.push(user.app_user_id);
    const role = await prisma.role.create({ data: { role_code: `${PREFIX}_R`, role_name: '단말 창고 시험' } });
    roleIds.push(role.role_id);
    await prisma.role_permission.create({ data: { role_id: role.role_id, permission_code: 'W-CO-06' } });
    await prisma.user_role.create({ data: { app_user_id: user.app_user_id, role_id: role.role_id } });
    cookie = `${SESSION_COOKIE}=${app.get(JwtService).sign({ sub: Number(user.app_user_id), typ: 'session' })}`;
  });

  afterAll(async () => {
    await prisma.terminal_extra_warehouse.deleteMany({ where: { terminal: { terminal_code: { startsWith: PREFIX } } } });
    await prisma.terminal.deleteMany({ where: { terminal_code: { startsWith: PREFIX } } });
    await prisma.warehouse.deleteMany({ where: { warehouse_code: { startsWith: PREFIX } } });
    await prisma.idempotency_record.deleteMany({ where: { app_user_id: { in: userIds } } });
    await prisma.user_role.deleteMany({ where: { role_id: { in: roleIds } } });
    await prisma.role_permission.deleteMany({ where: { role_id: { in: roleIds } } });
    await prisma.role.deleteMany({ where: { role_id: { in: roleIds } } });
    await prisma.app_user.deleteMany({ where: { app_user_id: { in: userIds } } });
    await prisma.plant.deleteMany({ where: { plant_id: { in: [ids.plant1, ids.plant2] } } });
    await app.close();
  });

  it('US5-1 같은 공장 창고로 등록하면 응답·목록에 warehouseId·warehouseName 이 실린다', async () => {
    const created = await create('M1', { warehouseId: Number(ids.whA) }).expect(201);
    expect(created.body).toMatchObject({ warehouseId: Number(ids.whA), warehouseName: `${PREFIX} whA` });

    const list = await request(app.getHttpServer()).get(PATH).query({ plantId: Number(ids.plant1) }).set('Cookie', cookie).expect(200);
    const row = list.body.items.find((t: { terminalId: number }) => t.terminalId === created.body.terminalId);
    expect(row).toMatchObject({ warehouseId: Number(ids.whA), warehouseName: `${PREFIX} whA` });
  });

  it('US5-1 창고 없이 등록하면 null 이고, 수정으로 지정했다가 비울 수 있다', async () => {
    const created = await create('M3', {}).expect(201);
    expect(created.body).toMatchObject({ warehouseId: null, warehouseName: null });

    const set = await update(created.body.terminalId, '1', { warehouseId: Number(ids.whA) }).expect(200);
    expect(set.body).toMatchObject({ warehouseId: Number(ids.whA) });
    const cleared = await update(created.body.terminalId, set.headers.etag as string, { warehouseId: null }).expect(200);
    expect(cleared.body).toMatchObject({ warehouseId: null, warehouseName: null });
  });

  it('US5-2 다른 공장 창고는 400 PLANT_MISMATCH, 사용 중지 창고는 400 INVALID', async () => {
    const other = await create('BAD1', { warehouseId: Number(ids.whOther) }).expect(400);
    expect(other.body.errors[0]).toMatchObject({ field: 'warehouseId', code: 'PLANT_MISMATCH' });
    const inactive = await create('BAD2', { warehouseId: Number(ids.whOff) }).expect(400);
    expect(inactive.body.errors[0]).toMatchObject({ field: 'warehouseId', code: 'INVALID' });

    const created = await create('M4', {}).expect(201);
    const moved = await update(created.body.terminalId, '1', { warehouseId: Number(ids.whOther) }).expect(400);
    expect(moved.body.errors[0]).toMatchObject({ field: 'warehouseId', code: 'PLANT_MISMATCH' });
  });

  it('창고 셋을 지정하면 목록·한 건에 기본 창고부터 실리고, 창고 없는 단말은 빈 배열이다', async () => {
    const created = await create('N1', { warehouseId: wh('whB'), warehouseIds: [wh('whA'), wh('whB'), wh('whC')] }).expect(201);
    const expected = ['whB', 'whA', 'whC'].map((key) => ({
      warehouseId: wh(key), warehouseCode: `${PREFIX}-${key}`, warehouseName: `${PREFIX} ${key}`, warehouseTypeCode: 'MATERIAL',
    }));
    expect(created.body).toMatchObject({ warehouseId: wh('whB'), warehouses: expected });
    const none = await create('N2', {}).expect(201);
    expect(none.body.warehouses).toEqual([]);

    const rows = await list({});
    expect(rows.find((row) => row.terminalId === created.body.terminalId)?.warehouses).toEqual(expected);
    const one = await request(app.getHttpServer()).get(`${PATH}/${created.body.terminalId}`).set('Cookie', cookie).expect(200);
    expect(one.body.warehouses).toEqual(expected);
  });

  it('warehouseIds 없이 수정하면 — 지정된 창고는 기본만 바꾸고, 생략은 그대로, 지정 안 된 창고는 하나만, null 은 모두 뺀다', async () => {
    const created = await create('N3', { warehouseId: wh('whA'), warehouseIds: [wh('whA'), wh('whB'), wh('whC')] }).expect(201);
    const id = created.body.terminalId as number;

    const switched = await update(id, '1', { warehouseId: wh('whC') }).expect(200);
    expect(assigned(switched.body)).toEqual([wh('whC'), wh('whA'), wh('whB')]);
    const untouched = await update(id, switched.headers.etag as string, {}).expect(200);
    expect(assigned(untouched.body)).toEqual([wh('whC'), wh('whA'), wh('whB')]);
    const single = await update(id, untouched.headers.etag as string, { warehouseId: wh('whD') }).expect(200);
    expect(assigned(single.body)).toEqual([wh('whD')]);
    const many = await update(id, single.headers.etag as string, { warehouseId: wh('whD'), warehouseIds: [wh('whA'), wh('whD')] }).expect(200);
    expect(assigned(many.body)).toEqual([wh('whD'), wh('whA')]);
    const cleared = await update(id, many.headers.etag as string, { warehouseId: null }).expect(200);
    expect(cleared.body).toMatchObject({ warehouseId: null, warehouses: [] });
    // 비운 뒤 다시 지정해도 전에 지정했던 창고가 되살아나지 않는다.
    const again = await update(id, cleared.headers.etag as string, { warehouseId: wh('whB') }).expect(200);
    expect(assigned(again.body)).toEqual([wh('whB')]);
  });

  it('⛔ 창고를 지정하고 기본을 비우거나 지정 목록 밖에서 고르면 400 warehouseId INVALID', async () => {
    for (const body of [
      { warehouseIds: [wh('whA')] },
      { warehouseId: null, warehouseIds: [wh('whA')] },
      { warehouseId: wh('whB'), warehouseIds: [wh('whA')] },
      { warehouseId: wh('whB'), warehouseIds: [] },
    ]) {
      const rejected = await create('BAD3', body).expect(400);
      expect(rejected.body.errors).toEqual([expect.objectContaining({ field: 'warehouseId', code: 'INVALID' })]);
    }
  });

  it('⛔ 다른 공장·사용 중지 창고는 몇 번째인지 짚어 400 이다', async () => {
    const body = { warehouseId: wh('whA'), warehouseIds: [wh('whA'), wh('whOther'), wh('whOff')] };
    const rejected = await create('BAD4', body).expect(400);
    expect(rejected.body.errors).toEqual([
      expect.objectContaining({ field: 'warehouseIds.1', code: 'PLANT_MISMATCH' }),
      expect.objectContaining({ field: 'warehouseIds.2', code: 'INVALID' }),
    ]);
  });

  it('기본이 아닌 창고로도 단말을 찾는다 — 등록 여부 조건과 함께 줘도', async () => {
    const both = await create('N4', { warehouseId: wh('whB'), warehouseIds: [wh('whB'), wh('whD')] }).expect(201);
    const other = await create('N5', { warehouseId: wh('whB') }).expect(201);
    for (const query of [{}, { registrationStatusCode: 'UNREGISTERED' }]) {
      const found = (await list({ ...query, warehouseId: wh('whD') })).map((row) => row.terminalId);
      expect(found).toContain(both.body.terminalId);
      expect(found).not.toContain(other.body.terminalId);
    }
    expect(await list({ registrationStatusCode: 'REGISTERED', warehouseId: wh('whD') })).toEqual([]);
  });

  it('배포 중 옛 서버가 기본 창고만 고친 단말 — 비웠으면 창고 없는 단말로 보고, 바꿨으면 같은 창고를 두 번 싣지 않는다', async () => {
    const created = await create('N6', { warehouseId: wh('whA'), warehouseIds: [wh('whA'), wh('whC')] }).expect(201);
    await prisma.terminal.update({ where: { terminal_id: created.body.terminalId }, data: { warehouse_id: null } });
    const one = await request(app.getHttpServer()).get(`${PATH}/${created.body.terminalId}`).set('Cookie', cookie).expect(200);
    expect(one.body).toMatchObject({ warehouseId: null, warehouses: [] });
    expect((await list({ warehouseId: wh('whC') })).map((row) => row.terminalId)).not.toContain(created.body.terminalId);

    await prisma.terminal.update({ where: { terminal_id: created.body.terminalId }, data: { warehouse_id: ids.whC } });
    const moved = await request(app.getHttpServer()).get(`${PATH}/${created.body.terminalId}`).set('Cookie', cookie).expect(200);
    expect(assigned(moved.body)).toEqual([wh('whC')]);
  });

  const wh = (key: string): number => Number(ids[key]);
  const assigned = (body: { warehouses: { warehouseId: number }[] }): number[] => body.warehouses.map((row) => row.warehouseId);

  async function list(query: object): Promise<{ terminalId: number; warehouses: unknown[] }[]> {
    const response = await request(app.getHttpServer()).get(PATH).query({ plantId: Number(ids.plant1), size: 200, ...query }).set('Cookie', cookie).expect(200);
    return response.body.items;
  }

  function create(suffix: string, extra: object) {
    return request(app.getHttpServer())
      .post(PATH)
      .set('Cookie', cookie)
      .set('Idempotency-Key', randomUUID())
      .send({ terminalCode: `${PREFIX}-${suffix}`, plantId: Number(ids.plant1), terminalTypeCode: 'MOBILE', statusCode: 'RUNNING', ...extra });
  }

  function update(terminalId: number, version: string, extra: object) {
    return request(app.getHttpServer())
      .put(`${PATH}/${terminalId}`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', randomUUID())
      .set('If-Match', version)
      .send({ plantId: Number(ids.plant1), terminalTypeCode: 'MOBILE', statusCode: 'RUNNING', ...extra });
  }
});
