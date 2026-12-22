/**
 * 단말 마스터.
 *
 * ⭐ 이 자원은 «토큰»을 낸다. 세션 쿠키와 같은 비밀키로 서명되므로, 종류를 구분하지
 * 않으면 단말 토큰이 같은 번호의 사용자 세션으로 풀린다 — 그 성질을 검사가 직접 친다.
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
import { Prisma } from '@prisma/client';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { hashPassword } from '../src/auth/password';
import { PrismaService } from '../src/prisma/prisma.service';

const LOGIN_ID = 'e2e-mdmterm-probe';
const NOPERM_ID = 'e2e-mdmterm-noperm';
const PASSWORD = '단말-마스터-검사-비밀번호';
const PREFIX = 'MDMTERM';
const ROLE = 'E2E_MDMTERM';

function validator(operation: string, status = '200'): ValidateFunction {
  const contract = JSON.parse(
    readFileSync(join(__dirname, '../contracts/mdm-기준정보.json'), 'utf8'),
  ) as object;
  const [method, path] = operation.split(' ');
  const pointer = `/paths/${path.replace(/~/g, '~0').replace(/\//g, '~1')}/${method.toLowerCase()}/responses/${status}/content/application~1json/schema`;
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  for (const f of ['int64', 'int32', 'double', 'float', 'binary', 'password']) ajv.addFormat(f, true);
  ajv.addSchema(contract, 'https://omf-mes.invalid/contract');
  return ajv.compile({ $ref: `https://omf-mes.invalid/contract#${pointer}` });
}

const key = (): string => randomUUID();

describe('단말 마스터 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let cookie: string[];
  let noPermCookie: string[];
  let plantId: number;
  let equipmentId: number;
  let processIds: number[];
  let otherPlantProcessId: bigint;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);

    await cleanup();
    const user = await prisma.app_user.create({
      data: { login_id: LOGIN_ID, user_name: '단말검사', status_code: 'EMPLOYED' },
    });
    await prisma.user_credential.create({
      data: { app_user_id: user.app_user_id, password_hash: await hashPassword(PASSWORD) },
    });
    const other = await prisma.app_user.create({
      data: { login_id: NOPERM_ID, user_name: '권한없음', status_code: 'EMPLOYED' },
    });
    await prisma.user_credential.create({
      data: { app_user_id: other.app_user_id, password_hash: await hashPassword(PASSWORD) },
    });
    noPermCookie = await login(NOPERM_ID);

    const role = await prisma.role.create({ data: { role_code: ROLE, role_name: '단말검사용' } });
    for (const permission of ['W-CO-06', 'M-CO-01']) {
      await prisma.role_permission.create({
        data: { role_id: role.role_id, permission_code: permission },
      });
    }
    await prisma.user_role.create({ data: { app_user_id: user.app_user_id, role_id: role.role_id } });
    cookie = await login();

    plantId = Number((await prisma.plant.findFirstOrThrow()).plant_id);
    const equipment = await prisma.equipment.create({
      data: {
        plant_id: plantId,
        equipment_code: `${PREFIX}-EQ`,
        equipment_name: '프레스 1호기',
        equipment_type_code: 'PRESS',
        status_code: 'IN_SERVICE',
      },
    });
    equipmentId = Number(equipment.equipment_id);
    // 공정은 시드에 없다 — 검사 대상을 직접 세운다.
    processIds = [];
    for (const n of [1, 2]) {
      const created = await prisma.process.create({
        data: { plant_id: plantId,
          process_code: `${PREFIX}-P${n}`,
          process_name: `공정${n}`,
          process_type_code: 'ASSEMBLY',
        },
      });
      processIds.push(Number(created.process_id));
    }
    // 공정은 공장 하나에 속한다(사용자 결정 2026-12-16) — 다른 공장 공정을 따로 세운다.
    const entity = await prisma.legal_entity.create({
      data: { legal_entity_code: `${PREFIX}-LE`, legal_entity_name: '단말검사법인', country_code: 'VN', timezone_code: 'Asia/Ho_Chi_Minh' },
    });
    const otherPlant = await prisma.plant.create({
      data: { legal_entity_id: entity.legal_entity_id, plant_code: `${PREFIX}-P2`, plant_name: '단말검사다른공장', timezone_code: 'Asia/Ho_Chi_Minh' },
    });
    otherPlantProcessId = (await prisma.process.create({
      data: { plant_id: otherPlant.plant_id, process_code: `${PREFIX}-PX`, process_name: '다른공장공정', process_type_code: 'ASSEMBLY' },
    })).process_id;
  });

  afterAll(async () => {
    await cleanup();
    await app.close();
  });

  it('목록이 계약 스키마를 만족한다', async () => {
    const response = await request(app.getHttpServer())
      .get(`/api/mdm/terminals?plantId=${plantId}`)
      .set('Cookie', cookie)
      .expect(200);

    const validate = validator('GET /mdm/terminals');
    expect(validate(response.body)).toBe(true);
    expect(validate.errors ?? []).toEqual([]);
  });

  it('⛔ 권한이 없으면 등록이 403 이다', async () => {
    await request(app.getHttpServer())
      .post('/api/mdm/terminals')
      .set('Cookie', noPermCookie)
      .set('Idempotency-Key', key())
      .send(body(`${PREFIX}-X`))
      .expect(403);
  });

  it('⛔ 없는 단말 유형·상태 코드는 400 INVALID 다 — 두 그룹 다 시스템 소유다', async () => {
    const rejected = await request(app.getHttpServer())
      .post('/api/mdm/terminals')
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .send(body(`${PREFIX}-BAD`, { terminalTypeCode: 'ADMIN_WEB', statusCode: 'NORMAL' }))
      .expect(400);

    // ADMIN_WEB·NORMAL 은 옛 시드 값이다 — 사전에서 빠진 뒤로는 is_active=false 라 같이 걸린다.
    expect(rejected.body.errors).toEqual([
      { scope: 'field', field: 'terminalTypeCode', code: 'INVALID', message: expect.any(String) },
      { scope: 'field', field: 'statusCode', code: 'INVALID', message: expect.any(String) },
    ]);
  });

  it('⭐ 설비를 달면 코드·명이 함께 온다 — 헤더가 왕복 없이 그린다', async () => {
    const { id, etag } = await create(`${PREFIX}-A`, { equipmentId });

    const detail = await request(app.getHttpServer())
      .get(`/api/mdm/terminals/${id}`)
      .set('Cookie', cookie)
      .expect(200);

    const validate = validator('GET /mdm/terminals/{terminalId}');
    expect(validate(detail.body)).toBe(true);
    expect(validate.errors ?? []).toEqual([]);
    expect(etag).toMatch(/^\d+$/);
    // 「헤더가 «PRS-01 · 프레스 1호기»로 그리므로 함께 내린다」(계약).
    expect(detail.body.equipmentCode).toBe(`${PREFIX}-EQ`);
    expect(detail.body.equipmentName).toBe('프레스 1호기');
    expect(detail.body.tokenVersion).toBe(1);
    expect(detail.body.tokenIssuedAt).toBeUndefined();
  });

  it('⭐ 단말 코드는 수정 본문에 자리가 없다 — 키다', async () => {
    const { id, etag } = await create(`${PREFIX}-KEY`);

    const updated = await request(app.getHttpServer())
      .put(`/api/mdm/terminals/${id}`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .set('If-Match', etag)
      // 계약이 안 받는 칸을 억지로 실어 보낸다 — 구조로 막히는지 본다.
      .send({ ...updateBody(), terminalCode: `${PREFIX}-CHANGED` })
      .expect(200);

    expect(updated.body.terminalCode).toBe(`${PREFIX}-KEY`);
  });

  // ── 토큰 (F-4) ──────────────────────────────────────────────────────────

  it('⭐ 토큰을 발급하면 세대가 오르고 발급 시각이 남는다', async () => {
    const { id } = await create(`${PREFIX}-TK`);

    const issued = await request(app.getHttpServer())
      .post(`/api/mdm/terminals/${id}:issue-token`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .expect(201);

    const validate = validator('POST /mdm/terminals/{terminalId}:issue-token', '201');
    expect(validate(issued.body)).toBe(true);
    expect(validate.errors ?? []).toEqual([]);
    expect(issued.body.token.length).toBeGreaterThan(20);

    const detail = await request(app.getHttpServer())
      .get(`/api/mdm/terminals/${id}`)
      .set('Cookie', cookie)
      .expect(200);
    expect(detail.body.tokenVersion).toBe(2);
    expect(detail.body.tokenIssuedAt).toEqual(expect.any(String));
  });

  it('⭐ 재발급하면 세대가 또 오른다 — 이전 기기 전부가 끊긴다 (F-4)', async () => {
    const { id } = await create(`${PREFIX}-TK2`);

    const first = await issueToken(id);
    const second = await issueToken(id);

    const claims = (token: string): { tv: number; sub: number; typ: string } =>
      JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());

    expect(claims(second.body.token).tv).toBe(claims(first.body.token).tv + 1);
    expect(claims(second.body.token).sub).toBe(id);
  });

  it('⭐ 다른 기기에서 다시 받으면 옛 기기는 「로그인이 필요합니다」 대신 그 시각(공장 현지)을 듣는다(사용자 2026-12-16)', async () => {
    const { id } = await create(`${PREFIX}-TK3`);
    // 1분 전에 받은 토큰 — 서명 시각(iat)은 초 단위라 같은 초 안의 재발급과 갈리지 않는다.
    const jwt = app.get(JwtService);
    const { iat, exp: _exp, ...claims } = jwt.decode<{ iat: number; exp: number } & Record<string, unknown>>((await issueToken(id)).body.token);
    const old = await jwt.signAsync({ ...claims, iat: iat - 60 });
    await issueToken(id);
    const row = await prisma.terminal.findUniqueOrThrow({ where: { terminal_id: BigInt(id) }, select: { token_issued_at: true, plant: { select: { timezone_code: true } } } });
    const at = new Intl.DateTimeFormat('sv-SE', { timeZone: row.plant.timezone_code, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(row.token_issued_at as Date);

    const replaced = await request(app.getHttpServer()).get(`/api/mdm/terminals/${id}`).set('Authorization', `Bearer ${old}`).expect(401);
    expect(replaced.body.errors).toEqual([{ scope: 'screen', code: 'TERMINAL_TOKEN_REISSUED',
      message: `${at}에 토큰을 다시 받아 이 기기의 등록이 풀렸습니다(${PREFIX}-TK3). 관리웹에서 새 토큰을 받아 이 기기에 다시 등록하세요.` }]);
  });

  it('⛔ 단말 토큰을 세션 쿠키로 들이밀 수 없다 — 같은 비밀키로 서명된다', async () => {
    // sub 가 «단말 번호»라, 종류를 안 보면 같은 번호의 «사용자»로 풀린다.
    const { id } = await create(`${PREFIX}-CONFUSE`);
    const issued = await issueToken(id);

    const response = await request(app.getHttpServer())
      .get('/api/app/sessions/current')
      .set('Cookie', [`omf_session=${issued.body.token}`])
      .expect(401);
    expect(response.body.errors[0].scope).toBe('screen');
  });

  it('⭐ 같은 멱등키로 다시 발급하면 세대가 오르지 않는다', async () => {
    const { id } = await create(`${PREFIX}-IDEM`);
    const idempotencyKey = key();

    const first = await request(app.getHttpServer())
      .post(`/api/mdm/terminals/${id}:issue-token`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', idempotencyKey)
      .expect(201);
    const second = await request(app.getHttpServer())
      .post(`/api/mdm/terminals/${id}:issue-token`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', idempotencyKey)
      .expect(201);

    expect(second.body.token).toBe(first.body.token);
    const row = await prisma.terminal.findUniqueOrThrow({ where: { terminal_id: id } });
    expect(row.token_version).toBe(2);
  });

  it('⛔ 단말 유형을 바꾸면 옛 토큰이 끊긴다 — 두면 옛 기기가 새 유형의 권한을 얻는다', async () => {
    const { id } = await create(`${PREFIX}-RETYPE`);
    const token = (await issueToken(id)).body.token;
    const etag = (await request(app.getHttpServer()).get(`/api/mdm/terminals/${id}`).set('Cookie', cookie).expect(200)).headers.etag;
    // 두 유형이 다 부르는 읽기여야 끊김이 유형 거절과 갈린다.
    const read = () => request(app.getHttpServer())
      .get('/api/mdm/code-values?codeGroupCode=TERMINAL_TYPE').set('Authorization', `Bearer ${token}`);
    const put = (ifMatch: string, extra: Record<string, unknown>) => request(app.getHttpServer())
      .put(`/api/mdm/terminals/${id}`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .set('If-Match', ifMatch)
      .send(updateBody(extra))
      .expect(200);

    const sameType = await put(etag, {});
    await read().expect(200);

    await put(sameType.headers.etag, { terminalTypeCode: 'TRACKING_SYSTEM' });
    // 발급 없이 세대가 올랐다 — 다시 받은 시각은 까닭이 아니라 싣지 않는다.
    expect((await read().expect(401)).body.errors).toEqual([{ scope: 'screen', code: 'TERMINAL_TOKEN_REISSUED',
      message: `단말 토큰이 바뀌어 이 기기의 등록이 풀렸습니다(${PREFIX}-RETYPE). 관리웹에서 새 토큰을 받아 이 기기에 다시 등록하세요.` }]);
  });

  it('FR-007 MOBILE 등록 확인은 현재 토큰 세대만 기록하고 재발급 뒤 미등록으로 돌아간다', async () => {
    const { id } = await create(`${PREFIX}-REG`, { terminalTypeCode: 'MOBILE' });
    const path = `/api/mdm/terminals/${id}:confirm-registration`;
    const detail = async () => request(app.getHttpServer())
      .get(`/api/mdm/terminals/${id}`).set('Cookie', cookie).expect(200);

    expect((await detail()).body).toMatchObject({
      registrationStatusCode: 'UNREGISTERED', registrationConfirmedAt: null,
    });
    const firstToken = (await issueToken(id)).body.token;
    expect((await detail()).body.registrationStatusCode).toBe('UNREGISTERED');

    // A valid admin cookie is not a device registration confirmation.
    await request(app.getHttpServer()).post(path).set('Cookie', cookie)
      .set('Idempotency-Key', key()).send({}).expect(401);
    await request(app.getHttpServer()).post(path)
      .set('Authorization', `Bearer ${firstToken}`).send({}).expect(400);
    await request(app.getHttpServer()).post(path)
      .set('Authorization', `Bearer ${firstToken}`).set('Idempotency-Key', key())
      .send({ registered: true }).expect(400);
    await request(app.getHttpServer()).post(`/api/mdm/terminals/${id + 1}:confirm-registration`)
      .set('Authorization', `Bearer ${firstToken}`).set('Idempotency-Key', key())
      .send({}).expect(401);
    expect((await detail()).body.registrationStatusCode).toBe('UNREGISTERED');

    const confirmed = await request(app.getHttpServer()).post(path)
      .set('Authorization', `Bearer ${firstToken}`).set('Idempotency-Key', key())
      .send({}).expect(200);
    expect(confirmed.body).toMatchObject({
      terminalId: id, tokenVersion: 2, registrationStatusCode: 'REGISTERED',
      registrationConfirmedAt: expect.any(String),
    });
    const registered = await detail();
    expect(registered.body.registrationConfirmedAt).toBe(confirmed.body.registrationConfirmedAt);
    expect(registered.body.registrationStatusCode).toBe('REGISTERED');
    const list = await request(app.getHttpServer())
      .get(`/api/mdm/terminals?q=${PREFIX}-REG`).set('Cookie', cookie).expect(200);
    expect(list.body.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ terminalId: id, registrationStatusCode: 'REGISTERED' }),
    ]));

    const repeated = await request(app.getHttpServer()).post(path)
      .set('Authorization', `Bearer ${firstToken}`).set('Idempotency-Key', key())
      .send({}).expect(200);
    expect(repeated.body.registrationConfirmedAt).toBe(confirmed.body.registrationConfirmedAt);
    expect((await detail()).headers.etag).toBe(registered.headers.etag);

    const secondToken = (await issueToken(id)).body.token;
    expect((await detail()).body).toMatchObject({
      tokenVersion: 3, registrationStatusCode: 'UNREGISTERED', registrationConfirmedAt: null,
    });
    await request(app.getHttpServer()).post(path)
      .set('Authorization', `Bearer ${firstToken}`).set('Idempotency-Key', key())
      .send({}).expect(401);
    const newConfirmation = await request(app.getHttpServer()).post(path)
      .set('Authorization', `Bearer ${secondToken}`).set('Idempotency-Key', key())
      .send({}).expect(200);
    expect(newConfirmation.body.registrationStatusCode).toBe('REGISTERED');
  });

  it('FR-002 POP 등록 확인은 자기 단말의 현재 세대만 기록한다', async () => {
    const { id } = await create(`${PREFIX}-REG-POP`);
    const path = `/api/mdm/terminals/${id}:confirm-registration`;
    const detail = async () => request(app.getHttpServer())
      .get(`/api/mdm/terminals/${id}`).set('Cookie', cookie).expect(200);
    const firstToken = (await issueToken(id)).body.token;
    expect((await detail()).body.registrationStatusCode).toBe('UNREGISTERED');

    await request(app.getHttpServer()).post(path)
      .set('Idempotency-Key', key()).send({}).expect(401);
    await request(app.getHttpServer()).post(`/api/mdm/terminals/${id + 1}:confirm-registration`)
      .set('Authorization', `Bearer ${firstToken}`).set('Idempotency-Key', key())
      .send({}).expect(401);
    expect((await detail()).body.registrationStatusCode).toBe('UNREGISTERED');

    const confirmed = await request(app.getHttpServer()).post(path)
      .set('Authorization', `Bearer ${firstToken}`).set('Idempotency-Key', key())
      .send({}).expect(200);
    expect(confirmed.body).toMatchObject({
      terminalId: id, tokenVersion: 2, registrationStatusCode: 'REGISTERED',
      registrationConfirmedAt: expect.any(String),
    });
    expect((await detail()).body.registrationConfirmedAt).toBe(confirmed.body.registrationConfirmedAt);
    const repeated = await request(app.getHttpServer()).post(path)
      .set('Authorization', `Bearer ${firstToken}`).set('Idempotency-Key', key())
      .send({}).expect(200);
    expect(repeated.body.registrationConfirmedAt).toBe(confirmed.body.registrationConfirmedAt);

    const nextToken = (await issueToken(id)).body.token;
    expect((await detail()).body).toMatchObject({
      tokenVersion: 3, registrationStatusCode: 'UNREGISTERED', registrationConfirmedAt: null,
    });
    await request(app.getHttpServer()).post(path)
      .set('Authorization', `Bearer ${firstToken}`).set('Idempotency-Key', key())
      .send({}).expect(401);
    await request(app.getHttpServer()).post(path)
      .set('Authorization', `Bearer ${nextToken}`).set('Idempotency-Key', key())
      .send({}).expect(200);
  });

  it('추적 시스템 단말은 등록 확인 대상이 아니라 NOT_APPLICABLE 이다 — 토큰을 받아도 미등록으로 보이지 않는다', async () => {
    const { id } = await create(`${PREFIX}-REG-TRK`, { terminalTypeCode: 'TRACKING_SYSTEM' });
    const token = (await issueToken(id)).body.token;
    await request(app.getHttpServer()).post(`/api/mdm/terminals/${id}:confirm-registration`)
      .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', key())
      .send({}).expect(401);
    expect((await request(app.getHttpServer())
      .get(`/api/mdm/terminals/${id}`).set('Cookie', cookie).expect(200)).body).toMatchObject({
      registrationStatusCode: 'NOT_APPLICABLE', registrationConfirmedAt: null,
    });

    const listed = async (code: string) => (await request(app.getHttpServer())
      .get(`/api/mdm/terminals?q=${PREFIX}-REG&registrationStatusCode=${code}`).set('Cookie', cookie).expect(200))
      .body.items.map((item: { terminalId: number }) => item.terminalId);
    expect(await listed('NOT_APPLICABLE')).toEqual([id]);
    expect(await listed('UNREGISTERED')).not.toContain(id);
    expect(await listed('REGISTERED')).not.toContain(id);
  });

  it('FR-002 POP 화면 조회는 자기 현재세대에만 후보를 반환한다 (D3)', async () => {
    const { id } = await create(`${PREFIX}-SCREENS`);
    const path = `/api/mdm/terminals/${id}/accessible-screens`;
    const token = (await issueToken(id)).body.token;
    await request(app.getHttpServer()).get(path).expect(401);
    await request(app.getHttpServer()).get(path).set('Cookie', cookie).expect(401);
    await request(app.getHttpServer()).get(`/api/mdm/terminals/${id + 1}/accessible-screens`)
      .set('Authorization', `Bearer ${token}`).expect(401);
    const owned = await request(app.getHttpServer()).get(path)
      .set('Authorization', `Bearer ${token}`).expect(200);
    // ⭐ D3 — 공정 매핑이 0행인 단말은 «축 없는 화면»만 받는다. 전에는 `['P-01-01']` 고정이었다.
    //    P-06-01(창고 적재 위치 라벨 발행)도 공장 축이라 여기 든다(장부 P-28).
    //    P-04-07(출하 완료)도 공장 축이다 — 서버의 :complete 는 공정 플래그를 보지 않는다(피처 010).
    //    P-06-04(라벨 발행 이력 · 사용자 결정 2026-12-09)도 공장 축이다 — 서버가 단말 공장의 라벨만 낸다.
    //    P-05-03(금형 QR 라벨 발행 · 사용자 지시 2026-12-11)도 공장 축이다 — 툴 라벨 발행은 공정 플래그를 보지 않는다.
    expect(owned.body).toEqual({ screenCodes: ['P-01-01', 'P-02-12', 'P-04-07', 'P-04-09', 'P-05-01', 'P-05-02', 'P-05-03', 'P-06-01', 'P-06-04'] });
    expect(owned.headers['cache-control']).toBe('private, no-store');
    await issueToken(id);
    await request(app.getHttpServer()).get(path)
      .set('Authorization', `Bearer ${token}`).expect(401);

    const mobile = await create(`${PREFIX}-SCREENS-MOBILE`, { terminalTypeCode: 'MOBILE' });
    const mobileToken = (await issueToken(mobile.id)).body.token;
    await request(app.getHttpServer()).get(`/api/mdm/terminals/${mobile.id}/accessible-screens`)
      .set('Authorization', `Bearer ${mobileToken}`).expect(401);
  });

  it('FR-007 단말은 자기 현재 세대 상세만 읽는다 — 모바일이 등록 확인 전에 유형을 가른다 (P-11)', async () => {
    const mobile = await create(`${PREFIX}-DETAIL-MOBILE`, { terminalTypeCode: 'MOBILE' });
    const pop = await create(`${PREFIX}-DETAIL-POP`);
    const mobileToken = (await issueToken(mobile.id)).body.token;
    const popToken = (await issueToken(pop.id)).body.token;
    const read = (id: number, token: string) => request(app.getHttpServer())
      .get(`/api/mdm/terminals/${id}`).set('Authorization', `Bearer ${token}`);

    expect((await read(mobile.id, mobileToken).expect(200)).body).toMatchObject({
      terminalId: mobile.id, terminalTypeCode: 'MOBILE', registrationStatusCode: 'UNREGISTERED',
    });
    // 모바일에 POP 코드를 넣으면 이 응답의 유형으로 거절한다 — 등록 행을 건드리기 전이다.
    const popDetail = await read(pop.id, popToken).expect(200);
    expect(popDetail.body).toMatchObject({ terminalId: pop.id, terminalTypeCode: 'POP' });
    // 설비·창고는 단말 버전 밖에서도 바뀐다 — POP 이 304 로 옛 설비를 쓰지 않게 캐시하지 않는다(현장 2026-12-16).
    expect(popDetail.headers['cache-control']).toBe('private, no-store');
    await read(pop.id, mobileToken).expect(401);
    await read(mobile.id, popToken).expect(401);

    const nextMobileToken = (await issueToken(mobile.id)).body.token;
    expect((await read(mobile.id, mobileToken).expect(401)).body.errors[0].code).toBe('TERMINAL_TOKEN_REISSUED');
    await read(mobile.id, nextMobileToken).expect(200);
    await request(app.getHttpServer()).get(`/api/mdm/terminals/${mobile.id}/processes`)
      .set('Authorization', `Bearer ${nextMobileToken}`).expect(401);
  });

  // ── 공정 구성 ───────────────────────────────────────────────────────────

  it('⭐ 공정 구성을 통째로 바꾼다 — 보낸 기능 값을 그대로 저장하고, 빠진 칸은 켠다', async () => {
    const { id } = await create(`${PREFIX}-PROC`);

    const saved = await request(app.getHttpServer())
      .put(`/api/mdm/terminals/${id}/processes`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .set('If-Match', await processEtag(id))
      .send({ items: [{ processId: processIds[0], canStartWork: true, canInputResult: false, canCloseWorkOrder: false }] })
      .expect(200);

    const validate = validator('GET /mdm/terminals/{terminalId}/processes');
    expect(validate(saved.body)).toBe(true);
    expect(validate.errors ?? []).toEqual([]);
    expect(saved.body.items[0]).toMatchObject({
      canStartWork: true, canCompleteWork: true, canInputMaterial: true, canInputResult: false,
      canInputInspection: true, canPrintLabel: true, canCancelInput: true, canReturnMaterial: true,
      canCloseWorkOrder: false,
    });
  });

  it('⭐ 앞단 POP 은 투입·투입 취소만 — 저장한 값이 조회에도 그대로다', async () => {
    const { id } = await create(`${PREFIX}-PROC-INPUT`);
    const inputOnly = {
      canStartWork: false, canCompleteWork: false, canCloseWorkOrder: false, canInputMaterial: true, canInputResult: false,
      canInputInspection: false, canPrintLabel: false, canCancelInput: true, canReturnMaterial: false,
    };

    await putProcesses(id, [{ processId: processIds[0], ...inputOnly }]);
    const read = await request(app.getHttpServer())
      .get(`/api/mdm/terminals/${id}/processes`).set('Cookie', cookie).expect(200);

    expect(read.body.items).toEqual([expect.objectContaining({ processId: processIds[0], ...inputOnly })]);
  });

  it('⭐ D3 — 화면 이동 후보가 공정 매핑 플래그를 따른다', async () => {
    const { id } = await create(`${PREFIX}-SCREENS-FLAG`);
    await putProcesses(id, [{
      processId: processIds[0],
      canStartWork: true, canInputMaterial: true, canInputResult: true, canPrintLabel: true,
    }]);
    // ⛔ 토큰은 공정 구성 «뒤»에 뽑는다 — 발급이 token_version 을 올려 옛 토큰이 끊긴다.
    const token = (await issueToken(id)).body.token;

    const screens = await request(app.getHttpServer())
      .get(`/api/mdm/terminals/${id}/accessible-screens`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);

    // WIP-CHAIN-01 의 단말 10 구성 — 작업 사슬 화면이 전부 나온다.
    for (const code of ['P-01-01', 'P-02-01', 'P-02-03', 'P-02-04']) {
      expect(screens.body.screenCodes).toContain(code);
    }
  });

  it('⭐ 빠진 공정은 지워진다', async () => {
    const { id } = await create(`${PREFIX}-PROC2`);
    if (processIds.length < 2) return;

    await putProcesses(id, [{ processId: processIds[0], canStartWork: true }, { processId: processIds[1], canStartWork: true }]);
    const shrunk = await putProcesses(id, [{ processId: processIds[1], canStartWork: true }]);

    expect(shrunk.body.items).toHaveLength(1);
    expect(shrunk.body.items[0].processId).toBe(processIds[1]);
  });

  it('⛔ 같은 공정을 두 줄 보내면 몇 번째인지 짚는다', async () => {
    const { id } = await create(`${PREFIX}-PROC3`);

    const rejected = await request(app.getHttpServer())
      .put(`/api/mdm/terminals/${id}/processes`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .set('If-Match', await processEtag(id))
      .send({ items: [{ processId: processIds[0], canStartWork: true }, { processId: processIds[0], canStartWork: true }] })
      .expect(400);

    expect(rejected.body.errors[0]).toMatchObject({
      field: 'items[1].processId',
      code: 'UNIQUE_VIOLATION',
    });
  });

  it('⛔ 기능을 모두 끈 줄은 400 items[i] INVALID 다', async () => {
    const { id } = await create(`${PREFIX}-PROC4`);

    const rejected = await request(app.getHttpServer())
      .put(`/api/mdm/terminals/${id}/processes`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .set('If-Match', await processEtag(id))
      .send({ items: [{
        processId: processIds[0],
        canStartWork: false, canCompleteWork: false, canCloseWorkOrder: false, canInputMaterial: false, canInputResult: false,
        canInputInspection: false, canPrintLabel: false, canCancelInput: false, canReturnMaterial: false,
      }] })
      .expect(400);

    expect(rejected.body.errors).toEqual([
      expect.objectContaining({ field: 'items[0]', code: 'INVALID', message: '기능을 하나 이상 켜세요.' }),
    ]);
  });

  // ── 어디서든 사용 가능한 단말(omf-all-around#402) ───────────────────────

  it('⭐ 어디서든 사용 가능한 단말 — 만들면 모든 공정이 모든 기능 켬으로 배정되고, 새 공정도 자동으로 붙는다', async () => {
    const { id } = await create(`${PREFIX}-ANY`, { isAnyProcess: true });

    const detail = await request(app.getHttpServer()).get(`/api/mdm/terminals/${id}`).set('Cookie', cookie).expect(200);
    expect(detail.body.isAnyProcess).toBe(true);
    const total = await prisma.process.count({ where: ownPlant() });
    const rows = await prisma.terminal_process.findMany({ where: { terminal_id: id } });
    expect(rows).toHaveLength(total);
    expect(rows.map((row) => row.process_id)).not.toContain(otherPlantProcessId);
    expect(rows.every((row) => row.can_close_work_order && row.can_return_material && row.can_start_work)).toBe(true);

    // 새 공정 — DB 트리거가 줄을 더한다. 그 줄은 공정 코드 잠금(참조 건수)에 세지 않는다. 다른 공장 공정은 붙지 않는다.
    const created = await prisma.process.create({
      data: { plant_id: plantId, process_code: `${PREFIX}-ANYP`, process_name: '어디서든 새 공정', process_type_code: 'ASSEMBLY' },
    });
    const elsewhere = await prisma.process.create({
      data: { plant_id: (await prisma.process.findUniqueOrThrow({ where: { process_id: otherPlantProcessId } })).plant_id,
        process_code: `${PREFIX}-ANYX`, process_name: '다른 공장 새 공정', process_type_code: 'ASSEMBLY' },
    });
    try {
      expect(await prisma.terminal_process.findFirst({ where: { terminal_id: id, process_id: created.process_id } }))
        .toMatchObject({ can_input_material: true, can_close_work_order: true });
      expect(await prisma.terminal_process.findFirst({ where: { terminal_id: id, process_id: elsewhere.process_id } })).toBeNull();
      const process = await request(app.getHttpServer())
        .get(`/api/mdm/processes/${String(created.process_id)}`).set('Cookie', cookie).expect(200);
      expect(process.body.editability).toMatchObject({ codeEditable: true, referenceCount: 0 });
    } finally {
      await prisma.terminal_process.deleteMany({ where: { process_id: { in: [created.process_id, elsewhere.process_id] } } });
      await prisma.process.deleteMany({ where: { process_id: { in: [created.process_id, elsewhere.process_id] } } });
    }
  });

  it('⛔ 어디서든 사용 가능한 단말은 공정을 고르지 않는다 — 공정 구성 저장은 400 isAnyProcess INVALID', async () => {
    const { id } = await create(`${PREFIX}-ANY2`, { isAnyProcess: true });

    const rejected = await request(app.getHttpServer())
      .put(`/api/mdm/terminals/${id}/processes`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .set('If-Match', await processEtag(id))
      .send({ items: [{ processId: processIds[0] }] })
      .expect(400);
    expect(rejected.body.errors[0]).toMatchObject({ field: 'isAnyProcess', code: 'INVALID' });
  });

  it('⛔ 다른 공장 공정은 고를 수 없다 — 400 items[i].processId INVALID (사용자 결정 2026-12-16)', async () => {
    const { id } = await create(`${PREFIX}-XP`);

    const rejected = await request(app.getHttpServer())
      .put(`/api/mdm/terminals/${id}/processes`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .set('If-Match', await processEtag(id))
      .send({ items: [{ processId: processIds[0] }, { processId: Number(otherPlantProcessId) }] })
      .expect(400);
    expect(rejected.body.errors).toEqual([expect.objectContaining({ field: 'items[1].processId', code: 'INVALID' })]);
  });

  it('⭐ 수정으로 켜고 끈다 — 끄면 채워 둔 줄이 남고, 생략하면 지금 값을 둔다', async () => {
    const { id, etag } = await create(`${PREFIX}-ANY3`);
    const on = await request(app.getHttpServer())
      .put(`/api/mdm/terminals/${id}`).set('Cookie', cookie).set('Idempotency-Key', key()).set('If-Match', etag)
      .send(updateBody({ isAnyProcess: true })).expect(200);
    expect(on.body.isAnyProcess).toBe(true);
    expect(await prisma.terminal_process.count({ where: { terminal_id: id } })).toBe(await prisma.process.count({ where: ownPlant() }));

    const kept = await request(app.getHttpServer())
      .put(`/api/mdm/terminals/${id}`).set('Cookie', cookie).set('Idempotency-Key', key()).set('If-Match', on.headers.etag)
      .send(updateBody()).expect(200);
    expect(kept.body.isAnyProcess).toBe(true);

    const off = await request(app.getHttpServer())
      .put(`/api/mdm/terminals/${id}`).set('Cookie', cookie).set('Idempotency-Key', key()).set('If-Match', kept.headers.etag)
      .send(updateBody({ isAnyProcess: false })).expect(200);
    expect(off.body.isAnyProcess).toBe(false);
    expect(await prisma.terminal_process.count({ where: { terminal_id: id } })).toBe(await prisma.process.count({ where: ownPlant() }));
  });

  it('⛔ 어디서든 사용 가능은 POP 만 — 다른 유형이면 400 isAnyProcess INVALID', async () => {
    const rejected = await request(app.getHttpServer())
      .post('/api/mdm/terminals')
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .send(body(`${PREFIX}-ANYM`, { terminalTypeCode: 'MOBILE', isAnyProcess: true }))
      .expect(400);
    expect(rejected.body.errors[0]).toMatchObject({ field: 'isAnyProcess', code: 'INVALID' });
  });

  it('⭐ 창고 전용 단말은 공정 0건이 정상이다 — F-1 적용 범위', async () => {
    const { id } = await create(`${PREFIX}-WH`);

    const empty = await putProcesses(id, []);
    expect(empty.body.items).toEqual([]);
  });

  it('⛔ 중지는 지우지 않는다 — 기록이 참조로 남아 있다', async () => {
    const { id } = await create(`${PREFIX}-D`);
    const token = (await issueToken(id)).body.token;
    const { etag } = (await request(app.getHttpServer()).get(`/api/mdm/terminals/${id}`).set('Cookie', cookie).expect(200)).headers;

    const off = await request(app.getHttpServer())
      .post(`/api/mdm/terminals/${id}:deactivate`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .set('If-Match', etag)
      .expect(200);
    expect(off.body.isActive).toBe(false);
    // 중지된 단말의 토큰은 「로그인이 필요합니다」 대신 사용 중지를 알린다(사용자 2026-12-16).
    const stopped = await request(app.getHttpServer()).get(`/api/mdm/terminals/${id}`).set('Authorization', `Bearer ${token}`).expect(401);
    expect(stopped.body.errors).toEqual([{ scope: 'screen', code: 'TERMINAL_INACTIVE',
      message: `사용 중지된 단말입니다(${PREFIX}-D). 관리웹 시스템 관리 › 단말 관리에서 사용으로 바꾸세요.` }]);

    // 행은 남아 있다 — 상세로 여전히 읽힌다.
    await request(app.getHttpServer())
      .get(`/api/mdm/terminals/${id}`)
      .set('Cookie', cookie)
      .expect(200);
  });

  it('⛔ 낡은 If-Match 는 409 STALE_VERSION 이다', async () => {
    const { id, etag } = await create(`${PREFIX}-V`);

    await request(app.getHttpServer())
      .put(`/api/mdm/terminals/${id}`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .set('If-Match', etag)
      .send(updateBody())
      .expect(200);

    const stale = await request(app.getHttpServer())
      .put(`/api/mdm/terminals/${id}`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .set('If-Match', etag)
      .send(updateBody())
      .expect(409);
    expect(stale.body.conflictCause).toBe('user');
  });

  it('⛔ 없는 단말은 404 다', async () => {
    await request(app.getHttpServer())
      .get('/api/mdm/terminals/999999999')
      .set('Cookie', cookie)
      .expect(404);
  });

  // ── 도우미 ──────────────────────────────────────────────────────────────

  function updateBody(extra: Record<string, unknown> = {}): object {
    return { plantId, terminalTypeCode: 'POP', statusCode: 'RUNNING', ...extra };
  }

  function body(terminalCode: string, extra: Record<string, unknown> = {}): object {
    return { terminalCode, ...updateBody(extra) };
  }

  async function issueToken(id: number): Promise<{ body: { token: string } }> {
    const response = await request(app.getHttpServer())
      .post(`/api/mdm/terminals/${id}:issue-token`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .expect(201);
    return { body: response.body };
  }

  async function processEtag(id: number): Promise<string> {
    const response = await request(app.getHttpServer())
      .get(`/api/mdm/terminals/${id}/processes`)
      .set('Cookie', cookie)
      .expect(200);
    return response.headers.etag;
  }

  async function putProcesses(
    id: number,
    items: unknown[],
  ): Promise<{ body: { items: { processId: number }[] } }> {
    const response = await request(app.getHttpServer())
      .put(`/api/mdm/terminals/${id}/processes`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .set('If-Match', await processEtag(id))
      .send({ items })
      .expect(200);
    return { body: response.body };
  }

  async function create(
    terminalCode: string,
    extra: Record<string, unknown> = {},
  ): Promise<{ id: number; etag: string }> {
    const created = await request(app.getHttpServer())
      .post('/api/mdm/terminals')
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .send(body(terminalCode, extra))
      .expect(201);
    const detail = await request(app.getHttpServer())
      .get(`/api/mdm/terminals/${created.body.terminalId}`)
      .set('Cookie', cookie)
      .expect(200);
    return { id: created.body.terminalId, etag: detail.headers.etag };
  }

  async function login(loginId: string = LOGIN_ID): Promise<string[]> {
    const response = await request(app.getHttpServer())
      .post('/api/app/sessions')
      .set('Idempotency-Key', randomUUID())
      .send({ loginId, password: PASSWORD })
      .expect(200);
    const raw: unknown = response.headers['set-cookie'];
    return Array.isArray(raw) ? (raw as string[]) : [String(raw)];
  }

  /** 「어디서든」 단말이 갖는 공정 — 그 공장 공정. */
  function ownPlant(): Prisma.processWhereInput {
    return { plant_id: plantId };
  }

  async function cleanup(): Promise<void> {
    const terminals = await prisma.terminal.findMany({
      where: { terminal_code: { startsWith: PREFIX } },
      select: { terminal_id: true },
    });
    await prisma.terminal_process.deleteMany({
      where: { terminal_id: { in: terminals.map((t) => t.terminal_id) } },
    });
    await prisma.terminal.deleteMany({ where: { terminal_code: { startsWith: PREFIX } } });
    await prisma.equipment.deleteMany({ where: { equipment_code: { startsWith: PREFIX } } });
    await prisma.process.deleteMany({ where: { process_code: { startsWith: PREFIX } } });
    await prisma.plant.deleteMany({ where: { plant_code: { startsWith: PREFIX } } });
    await prisma.legal_entity.deleteMany({ where: { legal_entity_code: { startsWith: PREFIX } } });
    for (const id of [LOGIN_ID, NOPERM_ID]) {
      const target = await prisma.app_user.findUnique({ where: { login_id: id } });
      if (!target) continue;
      await prisma.idempotency_record.deleteMany({ where: { app_user_id: target.app_user_id } });
      await prisma.user_role.deleteMany({ where: { app_user_id: target.app_user_id } });
      await prisma.user_credential.deleteMany({ where: { app_user_id: target.app_user_id } });
      await prisma.app_user.delete({ where: { app_user_id: target.app_user_id } });
    }
    const role = await prisma.role.findUnique({ where: { role_code: ROLE } });
    if (role) {
      await prisma.role_permission.deleteMany({ where: { role_id: role.role_id } });
      await prisma.role.delete({ where: { role_id: role.role_id } });
    }
  }
});
