import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { SESSION_COOKIE } from '../src/auth/session-cookie';
import { PrismaService } from '../src/prisma/prisma.service';

const LATEST = '/api/app/pop-releases/latest';
const INSTALLER = `${LATEST}/installer`;
const INSTALLER_BYTES = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0xff]);
const RELEASE = {
  buildId: 'main-a91cbe2e-261215',
  versionName: '0.1.0',
  sha256: createHash('sha256').update(INSTALLER_BYTES).digest('hex'),
  sizeBytes: INSTALLER_BYTES.length,
  publishedAt: '2026-12-15T00:00:00.000Z',
};
const FILE_NAME = `omf-mes-pop-${RELEASE.buildId}.exe`;
const TERMINAL_TYPES = ['MOBILE', 'POP'] as const;
type TerminalType = (typeof TERMINAL_TYPES)[number];

describe('POP 릴리스 (e2e)', () => {
  const prefix = `E2EPOPR${randomUUID().slice(0, 8).toUpperCase()}`;
  const previousRoot = process.env.POP_RELEASE_STORAGE_ROOT;
  const tokens = new Map<TerminalType, string>();
  let app: INestApplication;
  let prisma: PrismaService;
  let root: string;
  let manifestPath: string;
  let cookie: string;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'e2e-pop-release-'));
    manifestPath = join(root, 'latest.json');
    process.env.POP_RELEASE_STORAGE_ROOT = root;
    await writeFile(join(root, FILE_NAME), INSTALLER_BYTES);

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    const jwt = app.get(JwtService);
    const plant = await prisma.plant.findFirstOrThrow({ orderBy: { plant_id: 'asc' } });
    for (const type of TERMINAL_TYPES) {
      const terminal = await prisma.terminal.create({
        data: {
          terminal_code: `${prefix}-${type}`,
          plant_id: plant.plant_id,
          terminal_type_code: type,
          status_code: 'RUNNING',
        },
      });
      tokens.set(type, jwt.sign({
        sub: Number(terminal.terminal_id),
        typ: 'terminal',
        tv: terminal.token_version,
        terminalCode: terminal.terminal_code,
        plantId: Number(plant.plant_id),
      }));
    }
    const user = await prisma.app_user.create({
      data: { login_id: prefix, user_name: prefix, status_code: 'EMPLOYED' },
    });
    cookie = `${SESSION_COOKIE}=${jwt.sign({ sub: Number(user.app_user_id), typ: 'session' })}`;
  });

  beforeEach(async () => {
    await writeFile(manifestPath, JSON.stringify({ ...RELEASE, fileName: FILE_NAME }));
  });

  afterAll(async () => {
    try {
      await prisma?.terminal.deleteMany({ where: { terminal_code: { in: TERMINAL_TYPES.map((type) => `${prefix}-${type}`) } } });
      await prisma?.app_user.deleteMany({ where: { login_id: prefix } });
    } finally {
      if (previousRoot === undefined) delete process.env.POP_RELEASE_STORAGE_ROOT;
      else process.env.POP_RELEASE_STORAGE_ROOT = previousRoot;
      await Promise.all([app?.close(), root && rm(root, { recursive: true, force: true })]);
    }
  });

  function getAsTerminal(path: string, type: TerminalType = 'POP'): request.Test {
    return request(app.getHttpServer()).get(path).set('Authorization', `Bearer ${tokens.get(type)}`);
  }

  it('POP 토큰 → 200 PopRelease, fileName 없음', async () => {
    await getAsTerminal(LATEST).expect(200, RELEASE);
  });

  it('MOBILE 토큰 → 401 PERMISSION_DENIED', async () => {
    for (const path of [LATEST, INSTALLER]) {
      const response = await getAsTerminal(path, 'MOBILE').expect(401);
      expect(response.body.errors[0].code).toBe('PERMISSION_DENIED');
    }
  });

  it('로그인 세션 → 401', async () => {
    await request(app.getHttpServer()).get('/api/app/sessions/current').set('Cookie', cookie).expect(200);
    for (const path of [LATEST, INSTALLER]) {
      await request(app.getHttpServer()).get(path).set('Cookie', cookie).expect(401);
    }
  });

  it('토큰 없음 → 401', async () => {
    for (const path of [LATEST, INSTALLER]) await request(app.getHttpServer()).get(path).expect(401);
  });

  it('latest.json 없음 → 404 POP_RELEASE_NOT_FOUND', async () => {
    await unlink(manifestPath);
    for (const path of [LATEST, INSTALLER]) {
      const response = await getAsTerminal(path).expect(404).expect('Content-Type', /application\/json/);
      expect(response.body.errors).toEqual([expect.objectContaining({ code: 'POP_RELEASE_NOT_FOUND' })]);
    }
  });

  it('깨진 latest.json → 503', async () => {
    await writeFile(manifestPath, '{');
    for (const path of [LATEST, INSTALLER]) {
      await getAsTerminal(path).expect(503).expect('Content-Type', /application\/json/);
    }
  });

  it('installer → 200, 바이트·Content-Length·ETag 가 파일과 같다', async () => {
    const response = await getAsTerminal(INSTALLER)
      .buffer(true)
      .parse((stream, callback) => {
        const chunks: Buffer[] = [];
        stream.on('data', (chunk: Buffer) => chunks.push(chunk));
        stream.on('end', () => callback(null, Buffer.concat(chunks)));
      })
      .expect(200)
      .expect('Content-Type', 'application/octet-stream')
      .expect('Content-Length', String(INSTALLER_BYTES.length))
      .expect('ETag', `"${RELEASE.sha256}"`)
      .expect('Content-Disposition', `attachment; filename="${FILE_NAME}"`)
      .expect('Cache-Control', 'no-store');
    expect(response.body).toEqual(INSTALLER_BYTES);
  });

  it('?x=1 → 401', async () => {
    for (const path of [LATEST, INSTALLER]) await getAsTerminal(path).query({ x: 1 }).expect(401);
  });
});
