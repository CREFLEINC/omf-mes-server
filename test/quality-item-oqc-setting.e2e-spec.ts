/** 공장별 품목 OQC 자동 의뢰 지정(사용자 결정 2026-12-21). 의뢰를 세우는 동작은 LOT 완료 시험이 본다. */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { SESSION_COOKIE } from '../src/auth/session-cookie';
import { TOKEN_TYPE } from '../src/auth/session-resolver.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { contractValidator } from './support/wip-lot-fixture';

const PREFIX = 'IOS21';
const PATH = '/api/quality/item-oqc-settings';

describe('공장별 품목 OQC 자동 의뢰 지정 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let manager: string;
  let outsider: string;
  let unitId: bigint;
  let plantA: number;
  let plantB: number;
  let finished: number;
  let material: number;
  const validateList = contractValidator('quality-03품질.json', 'GET /quality/item-oqc-settings');
  const validateSave = contractValidator('quality-03품질.json', 'PUT /quality/item-oqc-settings');

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    await cleanup();
    const legal = await prisma.legal_entity.create({
      data: { legal_entity_code: PREFIX, legal_entity_name: PREFIX, country_code: 'VN', timezone_code: 'Asia/Ho_Chi_Minh' },
    });
    const unit = await prisma.business_unit.create({ data: { legal_entity_id: legal.legal_entity_id, business_unit_code: `${PREFIX}-BU`, business_unit_name: PREFIX } });
    unitId = unit.business_unit_id;
    const plant = async (suffix: string): Promise<number> => Number((await prisma.plant.create({
      data: { legal_entity_id: legal.legal_entity_id, business_unit_id: unit.business_unit_id, plant_code: `${PREFIX}-${suffix}`, plant_name: suffix, timezone_code: 'Asia/Ho_Chi_Minh' },
    })).plant_id);
    plantA = await plant('A');
    plantB = await plant('B');
    const uom = await prisma.uom.findFirstOrThrow({ select: { uom_id: true } });
    const item = async (suffix: string, type: string): Promise<number> => Number((await prisma.item.create({
      data: { item_code: `${PREFIX}-${suffix}`, item_name: suffix, item_type_code: type, base_uom_id: uom.uom_id },
    })).item_id);
    finished = await item('FG', 'FINISHED');
    material = await item('RM', 'RAW_MATERIAL');
    manager = await cookieOf('W-04-03', { plantId: plantA, businessUnitId: Number(unit.business_unit_id) });
    outsider = await cookieOf('W-04-03', { plantId: plantB, businessUnitId: Number(unit.business_unit_id) }, 'OUT');
  });

  afterAll(async () => {
    await cleanup();
    await app.close();
  });

  const save = (body: object, cookie = manager) => request(app.getHttpServer()).put(PATH).set('Cookie', cookie).set('Idempotency-Key', randomUUID()).send(body);
  const list = (query: string, cookie = manager) => request(app.getHttpServer()).get(`${PATH}?${query}`).set('Cookie', cookie);

  it('지정한 적 없는 공장 · 품목은 줄이 없다 — 꺼짐이다', async () => {
    const { body } = await list(`plantId=${plantA}`).expect(200);

    expect(validateList(body)).toBe(true);
    expect(body.items).toEqual([]);
  });

  it('완제품을 켜면 목록에 나오고, 끄면 줄은 남고 꺼짐이 된다 — enabled 로 거른다', async () => {
    const on = await save({ plantId: plantA, itemId: finished, enabled: true }).expect(200);
    expect(validateSave(on.body)).toBe(true);
    expect(on.body).toMatchObject({ plantId: plantA, itemId: finished, itemCode: `${PREFIX}-FG`, enabled: true });
    expect((await list(`plantId=${plantA}&enabled=true`).expect(200)).body.items).toHaveLength(1);

    await save({ plantId: plantA, itemId: finished, enabled: false }).expect(200);
    expect((await list(`plantId=${plantA}&enabled=true`).expect(200)).body.items).toEqual([]);
    expect((await list(`plantId=${plantA}`).expect(200)).body.items).toMatchObject([{ itemId: finished, enabled: false }]);
  });

  it('같은 품목도 공장마다 따로다', async () => {
    await save({ plantId: plantA, itemId: finished, enabled: true }).expect(200);

    expect((await list(`plantId=${plantA}&enabled=true`).expect(200)).body.items).toHaveLength(1);
    expect((await list(`plantId=${plantB}`, outsider).expect(200)).body.items).toEqual([]);
  });

  it('완제품이 아니거나 없는 품목 · 없는 공장은 400 이다', async () => {
    const notFinished = await save({ plantId: plantA, itemId: material, enabled: true }).expect(400);
    expect(notFinished.body.errors[0]).toMatchObject({ field: 'itemId', code: 'INVALID' });
    await save({ plantId: plantA, itemId: 999999999, enabled: true }).expect(400);
    await save({ plantId: 999999999, itemId: finished, enabled: true }).expect(400);
  });

  it('계정 데이터 범위 밖 공장은 403 이다', async () => {
    await list(`plantId=${plantB}`).expect(403);
    await save({ plantId: plantB, itemId: finished, enabled: true }).expect(403);
  });

  it('검사기준 등록(W-06-02) 권한으로도 조회·저장한다', async () => {
    const standard = await cookieOf('W-06-02', { plantId: plantA, businessUnitId: Number(unitId) }, 'STD');

    await list(`plantId=${plantA}`, standard).expect(200);
    await save({ plantId: plantA, itemId: finished, enabled: true }, standard).expect(200);
  });

  it('권한이 없으면 403 이다', async () => {
    await list(`plantId=${plantA}`, await cookieOf('W-04-04', undefined, 'NOPERM')).expect(403);
  });

  async function cookieOf(permission: string, scope?: { plantId: number; businessUnitId: number }, tag = ''): Promise<string> {
    const name = `${PREFIX}_${permission}${tag}`;
    const user = await prisma.app_user.create({ data: { login_id: name, user_name: name, status_code: 'EMPLOYED' } });
    const role = await prisma.role.create({ data: { role_code: name, role_name: name } });
    await prisma.role_permission.create({ data: { role_id: role.role_id, permission_code: permission } });
    await prisma.user_role.create({ data: { app_user_id: user.app_user_id, role_id: role.role_id } });
    if (scope !== undefined) {
      await prisma.user_data_scope.create({ data: { app_user_id: user.app_user_id, business_unit_id: scope.businessUnitId, plant_id: scope.plantId } });
    }
    return `${SESSION_COOKIE}=${app.get(JwtService).sign({ sub: Number(user.app_user_id), typ: TOKEN_TYPE.SESSION })}`;
  }

  async function cleanup(): Promise<void> {
    const users = { app_user: { login_id: { startsWith: PREFIX } } };
    await prisma.idempotency_record.deleteMany({ where: users });
    await prisma.user_data_scope.deleteMany({ where: users });
    await prisma.user_role.deleteMany({ where: users });
    await prisma.app_user.deleteMany({ where: users.app_user });
    await prisma.role_permission.deleteMany({ where: { role: { role_code: { startsWith: PREFIX } } } });
    await prisma.role.deleteMany({ where: { role_code: { startsWith: PREFIX } } });
    await prisma.item_oqc_setting.deleteMany({ where: { plant: { plant_code: { startsWith: PREFIX } } } });
    await prisma.item.deleteMany({ where: { item_code: { startsWith: PREFIX } } });
    await prisma.plant.deleteMany({ where: { plant_code: { startsWith: PREFIX } } });
    await prisma.business_unit.deleteMany({ where: { business_unit_code: { startsWith: PREFIX } } });
    await prisma.legal_entity.deleteMany({ where: { legal_entity_code: PREFIX } });
  }
});
