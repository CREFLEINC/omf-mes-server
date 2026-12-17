/**
 * XRF 재질별 한도(W-06-27 · 사용자 결정 2026-12-17) — 등록·상세·수정·사용 안 함·다시 사용을 실 DB 로 본다.
 * 마이그레이션이 넣은 한도 묶음, 원소 순서, 코드 유일, 원소 검사, 권한, 낙관적 잠금.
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

const PREFIX = `XRF${randomUUID().slice(0, 6)}`;
const PATH = '/api/quality/xrf-materials';

const contract = JSON.parse(readFileSync(join(__dirname, '../contracts/mdm-기준정보.json'), 'utf8')) as object;
const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
for (const format of ['int64', 'int32', 'double', 'float', 'binary', 'password']) ajv.addFormat(format, true);
ajv.addSchema(contract, 'https://omf-mes.invalid/contract');
function validator(path: string, method: string, status: number): ValidateFunction {
  const pointer = `/paths/${path.replace(/~/g, '~0').replace(/\//g, '~1')}/${method}/responses/${status}/content/application~1json/schema`;
  return ajv.compile({ $ref: `https://omf-mes.invalid/contract#${pointer}` });
}

describe('XRF 재질별 한도 W-06-27 (e2e · 사용자 결정 2026-12-17)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const cookies: Record<string, string> = {};

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    cookies.manager = await userWith('manager', ['W-06-27']);
    cookies.none = await userWith('none', []);
  });

  afterAll(async () => {
    await prisma.xrf_material.deleteMany({ where: { material_code: { startsWith: PREFIX } } });
    const users = { app_user: { login_id: { startsWith: PREFIX } } };
    await prisma.idempotency_record.deleteMany({ where: users });
    await prisma.user_role.deleteMany({ where: users });
    await prisma.role_permission.deleteMany({ where: { role: { role_code: { startsWith: PREFIX } } } });
    await prisma.role.deleteMany({ where: { role_code: { startsWith: PREFIX } } });
    await prisma.app_user.deleteMany({ where: { login_id: { startsWith: PREFIX } } });
    await app.close();
  });

  async function userWith(key: string, permissions: string[]): Promise<string> {
    const user = await prisma.app_user.create({ data: { login_id: `${PREFIX}-${key}`, user_name: `XRF ${key}`, status_code: 'EMPLOYED' } });
    const role = await prisma.role.create({ data: { role_code: `${PREFIX}-${key}`, role_name: key } });
    for (const permission of permissions) await prisma.role_permission.create({ data: { role_id: role.role_id, permission_code: permission } });
    await prisma.user_role.create({ data: { app_user_id: user.app_user_id, role_id: role.role_id } });
    return `${SESSION_COOKIE}=${app.get(JwtService).sign({ sub: Number(user.app_user_id), typ: 'session' })}`;
  }

  const send = (method: 'post' | 'put', path: string, body?: object, headers: Record<string, string> = {}, as = cookies.manager) => {
    let call = request(app.getHttpServer())[method](path).set('Cookie', as).set('Idempotency-Key', randomUUID());
    for (const [name, value] of Object.entries(headers)) call = call.set(name, value);
    return call.send(body);
  };
  const get = (path: string, query: object = {}, as = cookies.manager) => request(app.getHttpServer()).get(path).query(query).set('Cookie', as);
  const body = (code: string, limits: object[] = [{ elementCode: 'Pb', upperLimitPpm: 100 }, { elementCode: 'Cd', upperLimitPpm: 5 }]) => ({
    materialCode: `${PREFIX}-${code}`,
    materialName: `시험 ${code}`,
    limits,
  });

  let materialId: number;

  it('마이그레이션이 넣은 한도 묶음 다섯이 나오고, 원소는 공통코드 순서다', async () => {
    const listed = await get(PATH, { size: 100 }, cookies.none).expect(200);
    expect(validator('/quality/xrf-materials', 'get', 200)(listed.body)).toBe(true);
    const codes = listed.body.items.map((item: { materialCode: string }) => item.materialCode);
    expect(codes).toEqual(expect.arrayContaining(['METAL-BRASS-ZINC', 'RESIN-OQC-AS', 'RESIN-OQC-SN', 'RESIN-PE', 'RESIN-STRICT']));
    const pe = listed.body.items.find((item: { materialCode: string }) => item.materialCode === 'RESIN-PE');
    expect(pe.limits).toEqual([
      { elementCode: 'Cr', upperLimitPpm: 700 },
      { elementCode: 'Cl', upperLimitPpm: 900 },
      { elementCode: 'S', upperLimitPpm: 10000 },
      { elementCode: 'Br', upperLimitPpm: 900 },
      { elementCode: 'Cd', upperLimitPpm: 70 },
      { elementCode: 'Hg', upperLimitPpm: 700 },
      { elementCode: 'Pb', upperLimitPpm: 700 },
      { elementCode: 'Sn', upperLimitPpm: 900 },
      { elementCode: 'Sb', upperLimitPpm: 1000 },
    ]);
  });

  it('등록 — 보낸 순서와 상관없이 원소는 공통코드 순서로 돌려준다', async () => {
    const created = await send('post', PATH, body('A')).expect(201);
    expect(validator('/quality/xrf-materials', 'post', 201)(created.body)).toBe(true);
    expect(created.body).toMatchObject({ materialCode: `${PREFIX}-A`, nameVi: null, isActive: true });
    expect(created.body.limits.map((limit: { elementCode: string }) => limit.elementCode)).toEqual(['Cd', 'Pb']);
    materialId = created.body.xrfMaterialId;
  });

  it('같은 재질 코드는 등록 · 수정 모두 400 UNIQUE_VIOLATION 이다', async () => {
    const duplicate = await send('post', PATH, body('A')).expect(400);
    expect(duplicate.body.errors[0]).toMatchObject({ field: 'materialCode', code: 'UNIQUE_VIOLATION' });
    const other = await send('post', PATH, body('D')).expect(201);
    const etag = (await get(`${PATH}/${other.body.xrfMaterialId}`).expect(200)).headers.etag;
    const renamed = await send('put', `${PATH}/${other.body.xrfMaterialId}`, body('A'), { 'If-Match': etag }).expect(400);
    expect(renamed.body.errors[0]).toMatchObject({ field: 'materialCode', code: 'UNIQUE_VIOLATION' });
    expect((await get(`${PATH}/${other.body.xrfMaterialId}`).expect(200)).body.limits).toHaveLength(2);
  });

  it('같은 원소 두 번 · 없는 원소 · 한도 0줄 · 음수 한도는 400 이다', async () => {
    const twice = await send('post', PATH, body('B', [{ elementCode: 'Pb', upperLimitPpm: 1 }, { elementCode: 'Pb', upperLimitPpm: 2 }])).expect(400);
    expect(twice.body.errors[0]).toMatchObject({ field: 'limits[1].elementCode', code: 'INVALID' });
    const unknown = await send('post', PATH, body('B', [{ elementCode: 'Zn', upperLimitPpm: 1 }])).expect(400);
    expect(unknown.body.errors[0]).toMatchObject({ field: 'limits[0].elementCode', code: 'INVALID' });
    await send('post', PATH, body('B', [])).expect(400);
    await send('post', PATH, body('B', [{ elementCode: 'Pb', upperLimitPpm: -1 }])).expect(400);
    expect(await prisma.xrf_material.count({ where: { material_code: `${PREFIX}-B` } })).toBe(0);
  });

  it('쓰기는 W-06-27 이 없으면 403 이고, 읽기는 로그인만 본다', async () => {
    await send('post', PATH, body('C'), {}, cookies.none).expect(403);
    await get(`${PATH}/${materialId}`, {}, cookies.none).expect(200);
  });

  it('수정 — 한도를 통째로 바꾸고, 낡은 ETag 는 409 다', async () => {
    const current = await get(`${PATH}/${materialId}`).expect(200);
    expect(validator('/quality/xrf-materials/{xrfMaterialId}', 'get', 200)(current.body)).toBe(true);
    const updated = await send('put', `${PATH}/${materialId}`, { ...body('A', [{ elementCode: 'Hg', upperLimitPpm: 20 }]), nameVi: 'Thử' }, { 'If-Match': current.headers.etag }).expect(200);
    expect(updated.body).toMatchObject({ nameVi: 'Thử', limits: [{ elementCode: 'Hg', upperLimitPpm: 20 }] });
    await send('put', `${PATH}/${materialId}`, body('A'), { 'If-Match': current.headers.etag }).expect(409);
  });

  it('사용 안 함이면 기본 목록에서 빠지고, 다시 사용하면 나온다', async () => {
    const codes = async (query: object) =>
      (await get(PATH, { q: PREFIX, ...query }).expect(200)).body.items.map((item: { materialCode: string }) => item.materialCode);
    let etag = (await get(`${PATH}/${materialId}`).expect(200)).headers.etag;
    const off = await send('post', `${PATH}/${materialId}:deactivate`, undefined, { 'If-Match': etag }).expect(200);
    expect(off.body.isActive).toBe(false);
    expect(await codes({})).not.toContain(`${PREFIX}-A`);
    expect(await codes({ includeInactive: true })).toContain(`${PREFIX}-A`);
    etag = off.headers.etag;
    await send('post', `${PATH}/${materialId}:activate`, undefined, { 'If-Match': etag }).expect(200);
    expect(await codes({})).toContain(`${PREFIX}-A`);
  });

  it('없는 재질은 404 다', async () => {
    await get(`${PATH}/999999999`).expect(404);
  });
});
