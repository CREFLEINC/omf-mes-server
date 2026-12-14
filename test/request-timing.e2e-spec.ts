/**
 * 요청 시간 기록(성능 #1395 0-2)이 실제 앱 길(전역 프리픽스·인증 가드)에서 경로 틀·누구를 제대로 잡는지.
 * 기록의 규칙(기준·5xx·499·경로 틀)은 `request-timing-rules.e2e-spec.ts`, 요약 계산은 `route-stats.spec.ts` 가 본다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { hashPassword } from '../src/auth/password';
import { PrismaService } from '../src/prisma/prisma.service';

const LOGIN_ID = 'e2e-request-timing';
const PASSWORD = '요청-시간-기록-비밀번호';

interface Line {
  type: string;
  route: string;
  status?: number;
  who?: string | null;
}

describe('요청 시간 기록 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let cookie: string[];
  let userId = 0;
  let lines: Line[] = [];
  let writeSpy: jest.SpyInstance;

  beforeAll(async () => {
    // setup-request-log.ts 가 끈 것을 이 파일만 켠다 — 모든 요청을 개별 줄로.
    process.env.REQUEST_LOG = 'on';
    process.env.REQUEST_LOG_SLOW_MS = '0';
    const original = process.stdout.write.bind(process.stdout);
    writeSpy = jest.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown, ...rest: unknown[]) => {
      const text = String(chunk);
      if (text.startsWith('{"type":"http_')) {
        lines.push(JSON.parse(text) as Line);
        return true;
      }
      return original(chunk as string, ...(rest as []));
    });

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);

    await cleanup();
    const user = await prisma.app_user.create({
      data: { login_id: LOGIN_ID, user_name: '요청시간검사', status_code: 'EMPLOYED' },
    });
    userId = Number(user.app_user_id);
    await prisma.user_credential.create({
      data: { app_user_id: user.app_user_id, password_hash: await hashPassword(PASSWORD) },
    });
    const response = await request(app.getHttpServer())
      .post('/api/app/sessions')
      .set('Idempotency-Key', randomUUID())
      .send({ loginId: LOGIN_ID, password: PASSWORD })
      .expect(200);
    const raw: unknown = response.headers['set-cookie'];
    cookie = Array.isArray(raw) ? (raw as string[]) : [String(raw)];
  });

  beforeEach(() => {
    lines = [];
  });

  afterAll(async () => {
    await cleanup();
    await app.close();
    writeSpy.mockRestore();
    delete process.env.REQUEST_LOG;
    delete process.env.REQUEST_LOG_SLOW_MS;
  });

  async function cleanup(): Promise<void> {
    const users = await prisma.app_user.findMany({ where: { login_id: LOGIN_ID }, select: { app_user_id: true } });
    const ids = users.map((row) => row.app_user_id);
    await prisma.user_credential.deleteMany({ where: { app_user_id: { in: ids } } });
    await prisma.app_user.deleteMany({ where: { app_user_id: { in: ids } } });
  }

  const slow = (): Line[] => lines.filter((line) => line.type === 'http_slow');

  it('전역 프리픽스를 포함한 경로 틀로 남기고, 로그인한 사람은 번호로 남긴다', async () => {
    await request(app.getHttpServer()).get('/api/mdm/items/999999999').set('Cookie', cookie);

    expect(slow()).toEqual([
      expect.objectContaining({ route: '/api/mdm/items/:itemId', who: `user:${userId}` }),
    ]);
  });

  it('인증 가드가 막은 401 도 센다', async () => {
    await request(app.getHttpServer()).get('/api/mdm/items').expect(401);

    expect(slow()).toEqual([expect.objectContaining({ route: '/api/mdm/items', status: 401, who: null })]);
  });

  it('health 는 세지 않는다', async () => {
    await request(app.getHttpServer()).get('/api/health').expect(200);

    expect(lines.filter((line) => line.route === '/api/health')).toEqual([]);
  });
});
