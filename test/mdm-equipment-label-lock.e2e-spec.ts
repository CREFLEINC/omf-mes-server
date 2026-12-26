/**
 * 라벨이 나간 설비는 코드를 바꾸지 못한다(사용자 결정 2026-12-26) — 붙여 둔 QR 에 든 설비 코드가 읽히지 않게 된다.
 * 금형과 같은 규칙이고, 라벨 발행과 코드 변경은 설비 행 잠금으로 한 줄로 선다.
 */
import { INestApplication } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { hashPassword } from '../src/auth/password';
import { PrismaService } from '../src/prisma/prisma.service';

const LOGIN_ID = 'e2e-eqlock-probe';
const PASSWORD = '설비-라벨-잠금-검사';
const PREFIX = 'EQLOCK';
const ROLE = 'E2E_EQLOCK';

describe('라벨이 나간 설비의 코드 잠금 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let cookie: string[];
  let plantId: number;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    await cleanup();

    const user = await prisma.app_user.create({ data: { login_id: LOGIN_ID, user_name: '설비라벨검사', status_code: 'EMPLOYED' } });
    await prisma.user_credential.create({ data: { app_user_id: user.app_user_id, password_hash: await hashPassword(PASSWORD) } });
    const role = await prisma.role.create({ data: { role_code: ROLE, role_name: '설비라벨검사용' } });
    // 설비 마스터(W-05-12)와 라벨 발행(P-05-03).
    for (const permission of ['W-05-12', 'P-05-03']) await prisma.role_permission.create({ data: { role_id: role.role_id, permission_code: permission } });
    await prisma.user_role.create({ data: { app_user_id: user.app_user_id, role_id: role.role_id } });
    const login = await http().post('/api/app/sessions').set('Idempotency-Key', randomUUID()).send({ loginId: LOGIN_ID, password: PASSWORD }).expect(200);
    const raw: unknown = login.headers['set-cookie'];
    cookie = Array.isArray(raw) ? (raw as string[]) : [String(raw)];
    plantId = Number((await prisma.plant.findFirstOrThrow()).plant_id);
  });

  afterAll(async () => {
    await cleanup();
    await app.close();
  });

  it('라벨을 낸 설비는 코드를 못 바꾸고 이름은 바꾼다 — 상세가 까닭을 LABEL_ISSUED 로 알린다', async () => {
    const code = `${PREFIX}-A`;
    const { id, etag } = await create(code);
    expect((await detail(id)).body.editability).toMatchObject({ codeEditable: true, reason: 'EDITABLE' });
    await issueLabel(id).expect(201);

    expect((await detail(id)).body.editability).toEqual({ codeEditable: false, reason: 'LABEL_ISSUED', referenceCount: 0 });
    const rejected = await update(id, etag, `${code}-NEW`).expect(400);
    expect(rejected.body.errors[0]).toMatchObject({
      field: 'equipmentCode', code: 'STATE_LOCKED', message: '라벨이 1회 발행돼 현장에 나가 있어 코드를 바꿀 수 없습니다.',
    });

    const renamed = await update(id, etag, code, '사출기 7호').expect(200);
    expect(renamed.body).toMatchObject({ equipmentCode: code, equipmentName: '사출기 7호' });
  });

  it('라벨을 내지 않은 설비는 코드를 바꾼다 — 다른 설비의 라벨은 세지 않는다', async () => {
    const labelled = await create(`${PREFIX}-B1`);
    const plain = await create(`${PREFIX}-B2`);
    await issueLabel(labelled.id).expect(201);

    const changed = await update(plain.id, plain.etag, `${PREFIX}-B2-NEW`).expect(200);
    expect(changed.body.equipmentCode).toBe(`${PREFIX}-B2-NEW`);
  });

  it('라벨 발행이 먼저 설비를 잡으면, 기다리던 코드 변경은 그 발행을 보고 거절된다', async () => {
    const code = `${PREFIX}-C`;
    const { id, etag } = await create(code);
    const blocker = await blockEquipment(id);
    try {
      const issue = issueLabel(id).then((response) => response);
      await waitForBlocked('%equipment_id AS target_id%FOR NO KEY UPDATE%');
      const change = update(id, etag, `${code}-NEW`).then((response) => response);
      await waitForBlocked('%SELECT equipment_code%FOR NO KEY UPDATE%');
      blocker.release();

      const [issued, rejected] = await Promise.all([issue, change]);
      expect(issued.status).toBe(201);
      expect(rejected.status).toBe(400);
      expect(rejected.body.errors[0]).toMatchObject({ field: 'equipmentCode', code: 'STATE_LOCKED' });
      expect((await detail(id)).body.equipment.equipmentCode).toBe(code);
    } finally {
      blocker.release();
      await blocker.done;
    }
  });

  // ── 도우미 ──────────────────────────────────────────────────────────────

  function http() {
    return request(app.getHttpServer());
  }

  const body = (equipmentCode: string, equipmentName = equipmentCode) => ({
    equipmentCode, equipmentName, equipmentTypeCode: 'INJECTION_MOLDING', calibrationRequired: false,
  });

  const detail = (id: number) => http().get(`/api/mdm/equipments/${id}`).set('Cookie', cookie).expect(200);

  async function create(equipmentCode: string): Promise<{ id: number; etag: string }> {
    const created = await http().post('/api/mdm/equipments').set('Cookie', cookie).set('Idempotency-Key', randomUUID())
      .send({ plantId, ...body(equipmentCode) }).expect(201);
    return { id: created.body.equipmentId, etag: (await detail(created.body.equipmentId)).headers.etag };
  }

  function update(id: number, etag: string, equipmentCode: string, equipmentName?: string): request.Test {
    return http().put(`/api/mdm/equipments/${id}`).set('Cookie', cookie).set('Idempotency-Key', randomUUID()).set('If-Match', etag)
      .send(body(equipmentCode, equipmentName));
  }

  function issueLabel(id: number): request.Test {
    return http().post('/api/app/document-issues').set('Cookie', cookie).set('Idempotency-Key', randomUUID())
      .send({ documentTypeCode: 'EQUIPMENT_LABEL', targets: [{ targetTypeCode: 'EQUIPMENT', targetId: id }] });
  }

  /** 다른 연결이 설비 행을 쥐고 있게 한다 — 놓을 때까지 발행도 코드 변경도 기다린다. */
  async function blockEquipment(id: number): Promise<{ release: () => void; done: Promise<void> }> {
    let unlock = (): void => undefined;
    let locked = (): void => undefined;
    const released = new Promise<void>((resolve) => (unlock = resolve));
    const acquired = new Promise<void>((resolve) => (locked = resolve));
    const done = prisma.$transaction(async (tx) => {
      await tx.$queryRaw(Prisma.sql`SELECT equipment_id FROM mdm.equipment WHERE equipment_id=${BigInt(id)} FOR NO KEY UPDATE`);
      locked();
      await released;
    });
    await acquired;
    return { release: unlock, done };
  }

  async function waitForBlocked(pattern: string): Promise<void> {
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      const rows = await prisma.$queryRaw<{ waiting: boolean }[]>(Prisma.sql`
        SELECT EXISTS (
          SELECT 1 FROM pg_stat_activity
          WHERE datname=current_database() AND pid <> pg_backend_pid() AND wait_event_type='Lock' AND query LIKE ${pattern}
        ) AS waiting`);
      if (rows[0]?.waiting) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`설비 잠금 대기를 관측하지 못했습니다: ${pattern}`);
  }

  async function cleanup(): Promise<void> {
    const equipments = await prisma.equipment.findMany({ where: { equipment_code: { startsWith: PREFIX } }, select: { equipment_id: true } });
    await prisma.document_issue_log.deleteMany({ where: { target_type_code: 'EQUIPMENT', target_id: { in: equipments.map((row) => row.equipment_id) } } });
    await prisma.equipment.deleteMany({ where: { equipment_code: { startsWith: PREFIX } } });
    const user = await prisma.app_user.findUnique({ where: { login_id: LOGIN_ID } });
    if (user) {
      await prisma.idempotency_record.deleteMany({ where: { app_user_id: user.app_user_id } });
      await prisma.user_role.deleteMany({ where: { app_user_id: user.app_user_id } });
      await prisma.user_credential.deleteMany({ where: { app_user_id: user.app_user_id } });
      await prisma.app_user.delete({ where: { app_user_id: user.app_user_id } });
    }
    const role = await prisma.role.findUnique({ where: { role_code: ROLE } });
    if (role) {
      await prisma.role_permission.deleteMany({ where: { role_id: role.role_id } });
      await prisma.role.delete({ where: { role_id: role.role_id } });
    }
  }
});
