/** 공장별 ERP 받기 · 보내기 설정(사용자 결정 2026-12-17). 실행기가 이 설정을 따르는지는 보내기 · 받기 실행기 시험이 본다. */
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
import { TOKEN_TYPE } from '../src/auth/session-resolver.service';
import { PrismaService } from '../src/prisma/prisma.service';

const PREFIX = 'EPS17';
const PATH = '/api/integration/erp-plant-settings';

describe('공장별 ERP 받기 · 보내기 설정 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let manager: string;
  let sender: string;
  let parts: number;
  let oa: number;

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
    const plant = async (suffix: string): Promise<number> => Number((await prisma.plant.create({
      data: { legal_entity_id: legal.legal_entity_id, plant_code: `${PREFIX}-${suffix}`, plant_name: suffix, timezone_code: 'Asia/Ho_Chi_Minh' },
    })).plant_id);
    parts = await plant('A');
    oa = await plant('B');
    manager = await cookieOf('W-06-10');
    sender = await cookieOf('W-06-12');
  });

  beforeEach(async () => {
    await prisma.erp_plant_setting.deleteMany({ where: { plant_id: { in: [parts, oa] } } });
    await prisma.integration_message.deleteMany({ where: { message_key: { startsWith: PREFIX } } });
  });

  afterAll(async () => {
    await cleanup();
    await app.close();
  });

  const save = (items: object[], cookie = manager) =>
    request(app.getHttpServer()).put(PATH).set('Cookie', cookie).set('Idempotency-Key', randomUUID()).send({ items });
  const list = (cookie = manager) => request(app.getHttpServer()).get(PATH).set('Cookie', cookie);
  const of = (body: { items: { plantId: number }[] }, plantId: number) => body.items.find((item) => item.plantId === plantId);

  async function held(codes: string[], status = 'PENDING'): Promise<bigint> {
    const message = await prisma.integration_message.create({ data: {
      message_key: `${PREFIX}-${randomUUID()}`, interface_code: `${PREFIX}-IF`, direction_code: 'OUTBOUND', target_type_code: 'WORK_ORDER',
      target_id: 1, payload: {}, status_code: status, held_plant_codes: codes,
    } });
    return message.integration_message_id;
  }

  it('저장한 적 없는 공장은 받기 · 보내기 모두 켜짐이고, 서버 전체 설정을 함께 준다', async () => {
    const { body } = await list().expect(200);

    expect(violations('get', body)).toEqual([]);
    // e2e 는 global-setup 이 서버 전체 받기 · 보내기를 끈다.
    expect(body).toMatchObject({ serverReceiveEnabled: false, serverSendEnabled: false });
    expect(of(body, oa)).toEqual({ plantId: oa, plantCode: `${PREFIX}-B`, plantName: 'B', receiveEnabled: true, sendEnabled: true, heldMessageCount: 0 });
  });

  it('보낸 공장만 바뀌고 받기 · 보내기가 따로 남는다', async () => {
    await save([{ plantId: parts, receiveEnabled: false, sendEnabled: true }]).expect(200);
    const { body } = await save([{ plantId: oa, receiveEnabled: true, sendEnabled: false }]).expect(200);

    expect(violations('put', body)).toEqual([]);
    expect(of(body, parts)).toMatchObject({ receiveEnabled: false, sendEnabled: true });
    expect(of(body, oa)).toMatchObject({ receiveEnabled: true, sendEnabled: false });
  });

  it('기다리는 송신을 공장마다 세고, 다시 켜면 그 공장 표시만 지운다', async () => {
    const both = await held([`${PREFIX}-A`, `${PREFIX}-B`]);
    await held([`${PREFIX}-B`]);
    await held([`${PREFIX}-B`], 'CANCELLED');
    const before = (await list().expect(200)).body;
    expect([of(before, parts), of(before, oa)]).toMatchObject([{ heldMessageCount: 1 }, { heldMessageCount: 2 }]);

    const { body } = await save([{ plantId: oa, receiveEnabled: true, sendEnabled: true }]).expect(200);

    expect([of(body, parts), of(body, oa)]).toMatchObject([{ heldMessageCount: 1 }, { heldMessageCount: 0 }]);
    const message = await request(app.getHttpServer()).get(`/api/integration/messages/${both}`).set('Cookie', manager).expect(200);
    expect(message.body.heldPlantCodes).toEqual([`${PREFIX}-A`]);
  });

  it('없는 공장 · 같은 공장 두 번은 400 이고 아무것도 저장하지 않는다', async () => {
    const off = { receiveEnabled: false, sendEnabled: false };
    const missing = await save([{ plantId: oa, ...off }, { plantId: 999_999_999, ...off }]).expect(400);
    const twice = await save([{ plantId: oa, ...off }, { plantId: oa, ...off }]).expect(400);

    expect(missing.body.errors).toMatchObject([{ field: 'items[1].plantId', code: 'INVALID' }]);
    expect(twice.body.errors).toMatchObject([{ field: 'items[1].plantId', code: 'UNIQUE_VIOLATION' }]);
    expect(await prisma.erp_plant_setting.count({ where: { plant_id: oa } })).toBe(0);
  });

  it('ERP 송신 화면 권한(W-06-12)은 보기만 한다', async () => {
    await list(sender).expect(200);
    await save([{ plantId: oa, receiveEnabled: true, sendEnabled: false }], sender).expect(403);
  });

  async function cookieOf(permission: string): Promise<string> {
    const name = `${PREFIX}_${permission}`;
    const user = await prisma.app_user.create({ data: { login_id: name, user_name: name, status_code: 'EMPLOYED' } });
    const role = await prisma.role.create({ data: { role_code: name, role_name: name } });
    await prisma.role_permission.create({ data: { role_id: role.role_id, permission_code: permission } });
    await prisma.user_role.create({ data: { app_user_id: user.app_user_id, role_id: role.role_id } });
    return `${SESSION_COOKIE}=${app.get(JwtService).sign({ sub: Number(user.app_user_id), typ: TOKEN_TYPE.SESSION })}`;
  }

  async function cleanup(): Promise<void> {
    await prisma.integration_message.deleteMany({ where: { message_key: { startsWith: PREFIX } } });
    await prisma.erp_plant_setting.deleteMany({ where: { plant: { plant_code: { startsWith: PREFIX } } } });
    await prisma.plant.deleteMany({ where: { plant_code: { startsWith: PREFIX } } });
    await prisma.legal_entity.deleteMany({ where: { legal_entity_code: PREFIX } });
    const users = { app_user: { login_id: { startsWith: PREFIX } } };
    await prisma.idempotency_record.deleteMany({ where: users });
    await prisma.user_role.deleteMany({ where: users });
    await prisma.app_user.deleteMany({ where: users.app_user });
    await prisma.role_permission.deleteMany({ where: { role: { role_code: { startsWith: PREFIX } } } });
    await prisma.role.deleteMany({ where: { role_code: { startsWith: PREFIX } } });
  }
});

function violations(method: 'get' | 'put', body: unknown): unknown[] {
  const contract = JSON.parse(readFileSync(join(__dirname, '../contracts/mdm-기준정보.json'), 'utf8')) as object;
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  for (const format of ['int64', 'int32', 'double', 'float', 'binary', 'password']) ajv.addFormat(format, true);
  ajv.addSchema(contract, 'https://omf-mes.invalid/contract');
  const pointer = `/paths/~1integration~1erp-plant-settings/${method}/responses/200/content/application~1json/schema`;
  const validate = ajv.compile({ $ref: `https://omf-mes.invalid/contract#${pointer}` });
  return validate(body) ? [] : validate.errors ?? [];
}
