/**
 * 세션·단말 확인 30초 기억(성능 #1395 1-2)이 쓰기 «바로 다음 요청»에 새 값을 보이는지 본다.
 * 쓰기 경로마다 하나씩 — 먼저 한 번 읽어 기억에 담고, 앱의 쓰기 경로로 바꾼 뒤 곧바로 다시 읽는다.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { hashPassword } from '../src/auth/password';
import { SESSION_COOKIE } from '../src/auth/session-cookie';
import { SessionService } from '../src/auth/session.service';
import { PrismaService } from '../src/prisma/prisma.service';

const TAG = 'E2E-AUTHCACHE';
const PASSWORD = '기억-검사-비밀번호';
const key = (): string => randomUUID();

describe('세션·단말 확인 기억 — 쓰기 바로 다음 요청 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let jwt: JwtService;
  let admin: string;
  let plantId: bigint;
  let businessUnitId: bigint;
  let seq = 0;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    jwt = app.get(JwtService);
    await cleanup();

    const entity = await prisma.legal_entity.create({
      data: { legal_entity_code: `${TAG}-LE`, legal_entity_name: 'LE', country_code: 'VN', timezone_code: 'Asia/Ho_Chi_Minh' },
    });
    businessUnitId = (await prisma.business_unit.create({
      data: { legal_entity_id: entity.legal_entity_id, business_unit_code: `${TAG}-BU`, business_unit_name: 'BU' },
    })).business_unit_id;
    plantId = (await prisma.plant.create({
      data: { legal_entity_id: entity.legal_entity_id, business_unit_id: businessUnitId, plant_code: `${TAG}-P`, plant_name: 'P', timezone_code: 'Asia/Ho_Chi_Minh' },
    })).plant_id;
    admin = (await makeUser(['W-CO-02', 'W-CO-06'])).cookie;
  });

  afterAll(async () => {
    await cleanup();
    await app.close();
  });

  async function cleanup(): Promise<void> {
    const tagged = { startsWith: TAG };
    const userIds = (await prisma.app_user.findMany({ where: { login_id: tagged }, select: { app_user_id: true } }))
      .map((row) => row.app_user_id);
    await prisma.worker.deleteMany({ where: { worker_no: tagged } });
    await prisma.terminal_process.deleteMany({ where: { terminal: { terminal_code: tagged } } });
    await prisma.terminal.deleteMany({ where: { terminal_code: tagged } });
    await prisma.idempotency_record.deleteMany({ where: { app_user_id: { in: userIds } } });
    await prisma.user_data_scope.deleteMany({ where: { app_user_id: { in: userIds } } });
    await prisma.user_role.deleteMany({ where: { app_user_id: { in: userIds } } });
    await prisma.user_credential.deleteMany({ where: { app_user_id: { in: userIds } } });
    await prisma.app_user.deleteMany({ where: { app_user_id: { in: userIds } } });
    await prisma.role_permission.deleteMany({ where: { role: { role_code: tagged } } });
    await prisma.role.deleteMany({ where: { role_code: tagged } });
    await prisma.plant.deleteMany({ where: { plant_code: tagged } });
    await prisma.business_unit.deleteMany({ where: { business_unit_code: tagged } });
    await prisma.legal_entity.deleteMany({ where: { legal_entity_code: tagged } });
  }

  async function makeRole(permissions: string[]): Promise<bigint> {
    seq += 1;
    const role = await prisma.role.create({ data: { role_code: `${TAG}-R${seq}`, role_name: `역할${seq}` } });
    await prisma.role_permission.createMany({
      data: permissions.map((permission_code) => ({ role_id: role.role_id, permission_code })),
    });
    return role.role_id;
  }

  /** 계정과 그 계정의 쿠키. 발급 시각을 10초 앞으로 당겨 비밀번호 변경 전 발급이 확실히 갈리게 한다. */
  async function makeUser(permissions: string[] = ['W-01-01']): Promise<{ id: bigint; roleId: bigint; cookie: string }> {
    seq += 1;
    const user = await prisma.app_user.create({ data: { login_id: `${TAG}-U${seq}`, user_name: `사용자${seq}` } });
    await prisma.user_credential.create({
      data: { app_user_id: user.app_user_id, password_hash: await hashPassword(PASSWORD), password_changed_at: new Date(Date.now() - 60_000) },
    });
    const roleId = await makeRole(permissions);
    await prisma.user_role.create({ data: { app_user_id: user.app_user_id, role_id: roleId } });
    return { id: user.app_user_id, roleId, cookie: await cookieOf(user.app_user_id) };
  }

  async function cookieOf(appUserId: bigint): Promise<string> {
    const iat = Math.floor(Date.now() / 1000) - 10;
    return `${SESSION_COOKIE}=${await jwt.signAsync({ sub: Number(appUserId), typ: 'session', iat }, { expiresIn: 3600 })}`;
  }

  const current = (cookie: string) => request(app.getHttpServer()).get('/api/app/sessions/current').set('Cookie', cookie);
  const etagOf = async (path: string): Promise<string> =>
    (await request(app.getHttpServer()).get(path).set('Cookie', admin).expect(200)).headers.etag as string;
  const write = (method: 'put' | 'post', path: string, body: object = {}, ifMatch?: string) => {
    const call = request(app.getHttpServer())[method](path).set('Cookie', admin).set('Idempotency-Key', key());
    return (ifMatch === undefined ? call : call.set('If-Match', ifMatch)).send(body);
  };

  it('⭐ 같은 쿠키를 거듭 읽어도 세션은 한 번만 만든다 — 로그아웃하면 그 쿠키의 기억을 지운다', async () => {
    const user = await makeUser();
    const build = jest.spyOn(app.get(SessionService), 'build');
    try {
      await current(user.cookie).expect(200);
      await current(user.cookie).expect(200);
      await current(user.cookie).expect(200);
      expect(build).toHaveBeenCalledTimes(1);

      await request(app.getHttpServer()).delete('/api/app/sessions/current')
        .set('Cookie', user.cookie).set('Idempotency-Key', key()).expect(204);
      await current(user.cookie).expect(200);
      expect(build).toHaveBeenCalledTimes(2);
    } finally {
      build.mockRestore();
    }
  });

  it('역할 배정을 바꾸면 다음 요청에 새 역할이 보인다', async () => {
    const user = await makeUser();
    const added = await makeRole(['W-CO-04']);
    await current(user.cookie).expect(200);

    await write('put', `/api/app/users/${user.id}/roles`, { roleIds: [Number(user.roleId), Number(added)] }).expect(200);

    expect((await current(user.cookie).expect(200)).body.permissions).toContain('W-CO-04');
  });

  it('데이터 범위를 바꾸면 다음 요청에 새 범위가 보인다', async () => {
    const user = await makeUser();
    expect((await current(user.cookie).expect(200)).body.scopes).toEqual([]);

    await write('put', `/api/app/users/${user.id}/data-scopes`, { scopes: [{ businessUnitId: Number(businessUnitId) }] }).expect(200);

    expect((await current(user.cookie).expect(200)).body.scopes).toEqual([{ businessUnitId: Number(businessUnitId) }]);
  });

  it('계정을 고치면 다음 요청에 새 이름이 보인다', async () => {
    const user = await makeUser();
    await current(user.cookie).expect(200);

    await write('put', `/api/app/users/${user.id}`, { userName: '바뀐 이름', statusCode: 'EMPLOYED' }, await etagOf(`/api/app/users/${user.id}`)).expect(200);

    expect((await current(user.cookie).expect(200)).body.userName).toBe('바뀐 이름');
  });

  it('⛔ 계정을 중지하면 다음 요청이 401 이다', async () => {
    const user = await makeUser();
    await current(user.cookie).expect(200);

    await write('post', `/api/app/users/${user.id}:deactivate`, {}, await etagOf(`/api/app/users/${user.id}`)).expect(200);

    await current(user.cookie).expect(401);
  });

  it('⛔ 관리자가 비밀번호를 초기화하면 그 전에 받은 쿠키가 다음 요청에 401 이다', async () => {
    const user = await makeUser();
    await current(user.cookie).expect(200);

    await write('post', `/api/app/users/${user.id}:reset-password`).expect(200);

    await current(user.cookie).expect(401);
  });

  it('⛔ 내 비밀번호를 바꾸면 다른 기기의 쿠키가 다음 요청에 401 이다', async () => {
    const user = await makeUser();
    const otherDevice = await cookieOf(user.id);
    await current(otherDevice).expect(200);

    await request(app.getHttpServer()).post('/api/app/users/me:change-password')
      .set('Cookie', user.cookie).set('Idempotency-Key', key())
      .send({ currentPassword: PASSWORD, newPassword: '새-비밀번호-5678' }).expect(204);

    await current(otherDevice).expect(401);
  });

  it('역할의 권한을 바꾸면 그 역할을 가진 계정의 다음 요청에 보인다', async () => {
    const user = await makeUser(['W-01-01']);
    await current(user.cookie).expect(200);

    await write('put', `/api/app/roles/${user.roleId}/permissions`, { permissionCodes: ['W-01-01', 'W-CO-04'] }).expect(200);

    expect((await current(user.cookie).expect(200)).body.permissions).toEqual(['W-01-01', 'W-CO-04']);
  });

  it('역할코드를 고치면 다음 요청에 새 코드가 보인다', async () => {
    const user = await makeUser();
    await current(user.cookie).expect(200);
    const roleCode = `${TAG}-RENAMED`;

    await write('put', `/api/app/roles/${user.roleId}`, { roleCode, roleName: '바뀐 역할' }, await etagOf(`/api/app/roles/${user.roleId}`)).expect(200);

    expect((await current(user.cookie).expect(200)).body.roles).toEqual([roleCode]);
  });

  it('⛔ 역할을 중지하면 다음 요청에서 그 권한이 빠진다', async () => {
    const user = await makeUser(['W-01-01']);
    expect((await current(user.cookie).expect(200)).body.permissions).toEqual(['W-01-01']);

    await write('post', `/api/app/roles/${user.roleId}:deactivate`, {}, await etagOf(`/api/app/roles/${user.roleId}`)).expect(200);

    expect((await current(user.cookie).expect(200)).body.permissions).toEqual([]);
  });

  it('작업자를 연결하면 다음 요청에 그 작업자가 보인다', async () => {
    const user = await makeUser();
    const worker = await prisma.worker.create({
      data: { worker_no: `${TAG}-W1`, worker_name: '작업자', business_unit_id: businessUnitId, plant_id: plantId, status_code: 'EMPLOYED' },
    });
    expect((await current(user.cookie).expect(200)).body.worker).toBeNull();

    await write('put', `/api/app/users/${user.id}/worker`, { workerId: Number(worker.worker_id) }).expect(200);

    expect((await current(user.cookie).expect(200)).body.worker).toMatchObject({ workerNo: `${TAG}-W1` });
  });

  describe('단말', () => {
    async function terminalWithToken(suffix: string): Promise<{ id: bigint; token: string }> {
      const terminal = await prisma.terminal.create({
        data: { terminal_code: `${TAG}-${suffix}`, plant_id: plantId, terminal_type_code: 'POP', status_code: 'RUNNING' },
      });
      const issued = await write('post', `/api/mdm/terminals/${terminal.terminal_id}:issue-token`).expect(201);
      return { id: terminal.terminal_id, token: issued.body.token as string };
    }
    // POP·모바일이 다 부르는 읽기 — 끊김이 유형 거절과 갈린다.
    const read = (token: string) => request(app.getHttpServer())
      .get('/api/mdm/code-values?codeGroupCode=TERMINAL_TYPE').set('Authorization', `Bearer ${token}`);

    it('⛔ 단말을 중지하면 다음 요청이 401 이다', async () => {
      const terminal = await terminalWithToken('T1');
      await read(terminal.token).expect(200);

      await write('post', `/api/mdm/terminals/${terminal.id}:deactivate`, {}, await etagOf(`/api/mdm/terminals/${terminal.id}`)).expect(200);

      await read(terminal.token).expect(401);
    });

    it('⛔ 토큰을 다시 발급하면 옛 토큰이 다음 요청에 401 이다', async () => {
      const terminal = await terminalWithToken('T2');
      await read(terminal.token).expect(200);

      await write('post', `/api/mdm/terminals/${terminal.id}:issue-token`).expect(201);

      await read(terminal.token).expect(401);
    });

    it('⛔ 단말을 고치면(유형) 다음 요청이 새 값으로 판정된다', async () => {
      const terminal = await terminalWithToken('T3');
      await read(terminal.token).expect(200);

      await write('put', `/api/mdm/terminals/${terminal.id}`, {
        plantId: Number(plantId), terminalTypeCode: 'MOBILE', statusCode: 'RUNNING',
      }, await etagOf(`/api/mdm/terminals/${terminal.id}`)).expect(200);

      await read(terminal.token).expect(401);
    });
  });
});
