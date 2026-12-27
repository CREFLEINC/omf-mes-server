import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { SESSION_COOKIE } from '../src/auth/session-cookie';
import { PrismaService } from '../src/prisma/prisma.service';

const PATH = '/api/app/client-events';
const OCCURRED_AT = '2026-12-27T03:00:00.000Z';

describe('화면 오류 · 느린 요청 기록 (e2e)', () => {
  const version = `E2ECE${randomUUID().slice(0, 8)}`;
  let app: INestApplication;
  let prisma: PrismaService;
  let userId: bigint;
  let cookie: string;
  const terminals = new Map<string, { id: bigint; token: string }>();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    const jwt = app.get(JwtService);
    const plant = await prisma.plant.findFirstOrThrow({ orderBy: { plant_id: 'asc' } });
    for (const type of ['POP', 'MOBILE', 'TRACKING_SYSTEM']) {
      const row = await prisma.terminal.create({
        data: { terminal_code: `${version}-${type}`, plant_id: plant.plant_id, terminal_type_code: type, status_code: 'RUNNING' },
      });
      terminals.set(type, {
        id: row.terminal_id,
        token: jwt.sign({
          sub: Number(row.terminal_id), typ: 'terminal', tv: row.token_version, terminalCode: row.terminal_code, plantId: Number(plant.plant_id),
        }),
      });
    }
    userId = (await prisma.app_user.create({ data: { login_id: version, user_name: version, status_code: 'EMPLOYED' } })).app_user_id;
    cookie = `${SESSION_COOKIE}=${jwt.sign({ sub: Number(userId), typ: 'session' })}`;
  });

  afterEach(() => prisma.client_event.deleteMany({ where: { app_version: version } }));

  afterAll(async () => {
    await prisma?.terminal.deleteMany({ where: { terminal_code: { startsWith: version } } });
    await prisma?.app_user.deleteMany({ where: { login_id: version } });
    await app?.close();
  });

  const slow = (extra: object = {}) => ({
    kindCode: 'SLOW_REQUEST', occurredAt: OCCURRED_AT, route: '/quality/lot-status', method: 'GET', path: '/trace/lots', httpStatus: 200,
    durationMs: 4200, ...extra,
  });
  const batch = (events: object[], appCode = 'WEB') => ({ appCode, appVersion: version, events });
  const post = (body: object) => request(app.getHttpServer()).post(PATH).send(body);
  const rows = () => prisma.client_event.findMany({ where: { app_version: version }, orderBy: { client_event_id: 'asc' } });

  it('권한이 하나도 없는 사용자의 기록도 받아 사용자와 함께 남기고, 질의는 버린다', async () => {
    const response = await post(batch([
      slow({ route: '/quality/lot-status?lot=689', path: '/trace/lots?q=%EB%B9%84%EB%B0%80' }),
      { kindCode: 'SCREEN_ERROR', occurredAt: OCCURRED_AT, route: '/a', message: 'x is not a function', stack: 'at y' },
    ])).set('Cookie', cookie).expect(202);

    expect(response.text).toBe('');
    expect(await rows()).toMatchObject([
      {
        kind_code: 'SLOW_REQUEST', app_code: 'WEB', route: '/quality/lot-status', path: '/trace/lots', http_status: 200, duration_ms: 4200,
        occurred_at: new Date(OCCURRED_AT), app_user_id: userId, terminal_id: null,
      },
      { kind_code: 'SCREEN_ERROR', message: 'x is not a function', stack: 'at y', path: null },
    ]);
  });

  it.each([['POP', 'POP'], ['MOBILE', 'PDA']])('%s 단말은 작업자 로그인 전에도 보낼 수 있다', async (type, appCode) => {
    const terminal = terminals.get(type);
    await post(batch([slow()], appCode)).set('Authorization', `Bearer ${terminal?.token ?? ''}`).expect(202);

    expect(await rows()).toMatchObject([{ app_code: appCode, terminal_id: terminal?.id, app_user_id: null }]);
  });

  it('로그인도 단말 토큰도 없거나 연동 단말이면 받지 않는다', async () => {
    await post(batch([slow()])).expect(401);
    await post(batch([slow()])).set('Authorization', `Bearer ${terminals.get('TRACKING_SYSTEM')?.token ?? ''}`).expect(401);

    expect(await rows()).toEqual([]);
  });

  it('한 번에 20건까지 받는다', async () => {
    await post(batch(Array.from({ length: 21 }, () => slow()))).set('Cookie', cookie).expect(400);
    await post(batch(Array.from({ length: 20 }, () => slow({ message: 'm'.repeat(500), stack: 's'.repeat(3000) })))).set('Cookie', cookie).expect(202);

    expect(await rows()).toHaveLength(20);
  });
});
