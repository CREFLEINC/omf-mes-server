/**
 * 역할 마스터와 기능 권한 목록.
 *
 * ⭐ 이 화면은 자기 자신을 잠글 수 있는 유일한 자리다 — 관리 권한 보유자를 0명으로
 * 만드는 저장이 400 `LAST_ADMIN` 으로 막히는지가 이 파일의 본체다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import Ajv2020, { ValidateFunction } from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { ROLE_REFERRERS } from '../src/app/access/role.service';
import { configureApp } from '../src/app.setup';
import { hashPassword } from '../src/auth/password';
import { PrismaService } from '../src/prisma/prisma.service';

const LOGIN_ID = 'e2e-approle-probe';
const NOPERM_ID = 'e2e-approle-noperm';
/**
 * ⛔ 「관리자를 한 명 더 세운다」 용도 전용 계정. NOPERM 을 빌려 쓰면 그 순간 그 계정이
 * `W-CO-02` 를 얻어, 뒤따르는 403 검사가 조용히 200 이 된다(실제로 그렇게 깨졌다).
 */
const HOLDER_ID = 'e2e-approle-holder';
const PASSWORD = '역할-검사-비밀번호';
const PREFIX = 'E2E_APPROLE';

function validator(operation: string): ValidateFunction {
  const contract = JSON.parse(
    readFileSync(join(__dirname, '../contracts/mdm-기준정보.json'), 'utf8'),
  ) as object;
  const [method, path] = operation.split(' ');
  const pointer = `/paths/${path.replace(/~/g, '~0').replace(/\//g, '~1')}/${method.toLowerCase()}/responses/${method === 'POST' && !path.includes(':') ? '201' : '200'}/content/application~1json/schema`;
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  for (const f of ['int64', 'int32', 'double', 'float', 'binary', 'password']) ajv.addFormat(f, true);
  ajv.addSchema(contract, 'https://omf-mes.invalid/contract');
  return ajv.compile({ $ref: `https://omf-mes.invalid/contract#${pointer}` });
}

const key = (): string => randomUUID();

describe('역할·기능 권한 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let cookie: string[];
  let noPermCookie: string[];
  let adminRoleId: number;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);

    await cleanup();
    const user = await prisma.app_user.create({
      data: { login_id: LOGIN_ID, user_name: '역할검사', status_code: 'EMPLOYED' },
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
    await prisma.app_user.create({
      data: { login_id: HOLDER_ID, user_name: '관리자보유', status_code: 'EMPLOYED' },
    });

    const role = await prisma.role.create({
      data: { role_code: `${PREFIX}_ADMIN`, role_name: '역할검사용 관리자' },
    });
    adminRoleId = Number(role.role_id);
    await prisma.role_permission.create({
      data: { role_id: role.role_id, permission_code: 'W-CO-02' },
    });
    await prisma.user_role.create({
      data: { app_user_id: user.app_user_id, role_id: role.role_id },
    });
    cookie = await login();
  });

  afterAll(async () => {
    await cleanup();
    await app.close();
  });

  it('⭐ 참조 목록이 DB 의 FK 와 정확히 같다', async () => {
    const rows = await prisma.$queryRawUnsafe<{ table: string; column: string }[]>(`
      SELECT n.nspname || '.' || r.relname AS "table",
             (SELECT a.attname FROM unnest(c.conkey) k
                JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k) AS "column"
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.confrelid
      JOIN pg_namespace tn ON tn.oid = t.relnamespace
      JOIN pg_class r ON r.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = r.relnamespace
      WHERE c.contype = 'f' AND tn.nspname = 'app' AND t.relname = 'role'
    `);
    // 옛 알림 구독은 2026-12-27 에 없앴다. 표는 다음 릴리스에서 지우므로 FK 만 남아 있다.
    const actual = rows
      .map((row) => `${row.table}.${row.column}`)
      .filter((name) => name !== 'app.notification_subscription_recipient.role_id')
      .sort();
    expect(ROLE_REFERRERS.map(([t, c]) => `${t}.${c}`).sort()).toEqual(actual);
  });

  // ── 기능 권한 목록 ──────────────────────────────────────────────────────

  it('⭐ 권한 목록이 격자의 열 129개를 쪽 없이 통째로 낸다', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/app/permissions')
      .set('Cookie', cookie)
      .expect(200);

    const validate = validator('GET /app/permissions');
    expect(validate(response.body)).toBe(true);
    expect(validate.errors ?? []).toEqual([]);
    // 설계 117 + 설계 밖 화면 16 — P-04-05(출하 단위 구성) · P-06-01(창고 적재 위치 라벨 발행)(장부 P-28) ·
    // W-03-11(PQC 검사 등록·조회)(장부 P-51) ·
    // P-02-14(자재 불량 등록)(장부 P-52) ·
    // W-06-16~23(ERP 데이터 조회 8)(장부 P-71) ·
    // P-04-06(OQC 출하검사 판정)(장부 P-80) ·
    // W-03-12(검사 수준 관리)(장부 P-87) ·
    // W-CO-12·W-CO-13(알림 연결 설정·발송 이력)(장부 P-92).
    // W-06-24(검사표 기준)·P-02-15(제품 검사표 입력)·W-03-13(제품 검사표 조회·출력)·W-03-14(제품 검사표 서명·승인)(장부 P-102).
    // W-02-09(LOT 생산 이력 조회)(장부 P-119).
    // W-CO-14(인계작업 알림 설정)(장부 P-134).
    // W-06-14(적치 규칙 마스터)는 없앴다(사용자 결정 2026-10-29).
    // W-CO-05(통합 대시보드)는 권한 대상에서 뺐다(사용자 결정 2026-11-03 · omf-all-around#229).
    // W-02-11(출고 요청 현황)·W-CO-15(공장 근무일 설정)(피처 003 · omf-all-around#66).
    // W-02-12(생산 창고 보충)(피처 004 · omf-all-around#230).
    // M-01-03·W-01-14·W-01-15·W-01-16·W-06-25(피처 005 · omf-all-around#254).
    // P-02-08·P-02-09·P-02-13(생산 포장·포장 라벨 재출력·PQC 제품 검사 POP 화면)은 없앴다(omf-all-around#293).
    // P-04-07(출하 완료)(피처 010 · omf-all-around#305).
    // P-04-08·M-04-05(피처 013 · omf-all-around#303): 143 → 145.
    // 건별 생략 결재(M-01-13 · W-01-02 · #353) · 품질 승인 처리(W-03-09 · #352)를 걷어 142,
    // W-03-12(검사 수준 관리)는 W-06-02 에 합쳤다(omf-all-around#357) — 141.
    // W-02-13·W-02-14(자재 기준 생산 추적·제품 기준 역추적 · 피처 015 · omf-all-around#355) — 143. 단위 시험 `permissions.spec.ts` 와 같은 수다.
    // W-06-26(교대 관리 · omf-all-around#318) — 144.
    // P-01-03·M-01-15(POP·PDA 반납 입고 · 피처 019 · omf-all-around#367) — 146.
    // W-02-05-FINAL(W/O 최종 마감 · 피처 017 · omf-all-around#363) — 147.
    // P-02-16(POP 반납 처리 · 피처 020 · omf-all-around#370) — 148.
    // M-01-16(PDA 생산창고 출고 · 피처 021 · omf-all-around#374) — 149.
    // W-03-01-WIP-ADJ(W-03-01 반제품 조정 · 피처 018 · omf-all-around#365) — 150.
    // P-06-02(창고 POP 재고 조회 · 사용자 결정 2026-12-02) — 151.
    // W-01-17·P-06-03(재고 직접 등록 · 직접 등록 LOT 라벨 · omf-all-around#376) — 153.
    // W-01-12(재고조정)는 없앴다 — 조정을 재고 현황 관리로 옮겼다(omf-all-around#394) — 152.
    // W-04-10(제품 폐기 요청)은 없앴다 — 현황 관리(W-01-07)로 옮겼다(omf-all-around#395) — 151.
    // P-04-05(출하 단위 구성)는 없앴다(포장·출하 단위 폐지 · 사용자 결정 2026-12-03) — 150.
    // P-04-04(재구성 신규 라벨 발행)·M-04-03(포장 재구성 스캔)은 없앴다(포장 폐지 · 2026-12-03) — 148.
    // P-04-01(출하 포장)·P-04-02(납품·포장 라벨 출력)도 없앴다(포장 폐지 · 2026-12-03) — 146.
    // W-01-04(재고실사)는 현황 관리(W-01-07)로 합쳐 없앴다(omf-all-around#393) — 145.
    // P-02-17(POP 작업 이력 · 사용자 결정 2026-12-09) — 146.
    // P-06-04(POP 라벨 발행 이력 · 사용자 결정 2026-12-09) — 147.
    // P-04-09(POP 출하 이력 · 사용자 결정 2026-12-09) — 148.
    // P-04-10(POP 검사 이력 · 사용자 결정 2026-12-09) — 149.
    // P-05-03(POP 금형 QR 라벨 발행 · 사용자 지시 2026-12-11) — 150.
    // P-04-11(POP 생산 창고 OQC · 사용자 결정 2026-12-16) — 151.
    // W-06-27(XRF 재질별 한도 · 사용자 결정 2026-12-17) — 152.
    // P-06-05(창고 POP 출고 요청 · 사용자 결정 2026-12-25) — 153.
    // W-06-25(공급사·품목 기본 정보)는 없앴다(사용자 결정 2026-11-25) — 152.
    // M-02-01(WIP 공정 이동 스캔)은 없앴다(사용자 결정 2026-12-28) — 151.
    // W-CO-16(자동 마감 설정 · 사용자 결정 2026-12-29) — 152.
    expect(response.body.items).toHaveLength(152);
    for (const retired of ['M-02-01', 'W-CO-05', 'P-02-08', 'P-02-09', 'P-02-13', 'W-01-12', 'W-01-04', 'P-04-05', 'P-04-04', 'M-04-03', 'P-04-01', 'P-04-02', 'W-06-25']) {
      expect(response.body.items.map((p: { code: string }) => p.code)).not.toContain(retired);
    }
    // 이 화면 자신의 권한이 목록에 있어야 격자에서 관리자를 만들 수 있다.
    expect(response.body.items.map((p: { code: string }) => p.code)).toContain('W-CO-02');
    expect(response.body.page).toBeUndefined();
  });

  // ── 역할 마스터 ─────────────────────────────────────────────────────────

  it('목록·상세가 계약 스키마를 만족하고 상세가 ETag 를 준다', async () => {
    const created = await create(`${PREFIX}_A`);

    const list = await request(app.getHttpServer())
      .get(`/api/app/roles?q=${PREFIX}`)
      .set('Cookie', cookie)
      .expect(200);
    const listValidate = validator('GET /app/roles');
    expect(listValidate(list.body)).toBe(true);
    expect(listValidate.errors ?? []).toEqual([]);

    const detail = await request(app.getHttpServer())
      .get(`/api/app/roles/${created.roleId}`)
      .set('Cookie', cookie)
      .expect(200);
    const detailValidate = validator('GET /app/roles/{roleId}');
    expect(detailValidate(detail.body)).toBe(true);
    expect(detailValidate.errors ?? []).toEqual([]);
    expect(detail.headers.etag).toBe('1');
    // 아무도 안 쓰는 새 역할이라 코드가 열려 있다.
    expect(detail.body.editability).toEqual({
      codeEditable: true,
      reason: 'EDITABLE',
      referenceCount: 0,
    });
    expect(detail.body.assignedUserCount).toBe(0);
  });

  it('⭐ 배정이 생기면 코드가 잠기고 배정 건수가 함께 오른다', async () => {
    const detail = await request(app.getHttpServer())
      .get(`/api/app/roles/${adminRoleId}`)
      .set('Cookie', cookie)
      .expect(200);

    // 이 역할은 검사 사용자에게 배정돼 있고 권한도 한 줄 붙어 있다.
    expect(detail.body.editability.reason).toBe('REFERENCED');
    expect(detail.body.editability.codeEditable).toBe(false);
    expect(detail.body.editability.referenceCount).toBeGreaterThanOrEqual(2);
    expect(detail.body.assignedUserCount).toBe(1);
  });

  it('수정하면 버전이 오르고 낡은 If-Match 는 409 STALE_VERSION 이다', async () => {
    const created = await create(`${PREFIX}_B`);

    const saved = await request(app.getHttpServer())
      .put(`/api/app/roles/${created.roleId}`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .set('If-Match', '1')
      .send({ roleCode: `${PREFIX}_B`, roleName: '고친 이름', description: '설명' })
      .expect(200);
    expect(saved.body.roleName).toBe('고친 이름');
    expect(saved.headers.etag).toBe('2');

    const stale = await request(app.getHttpServer())
      .put(`/api/app/roles/${created.roleId}`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .set('If-Match', '1')
      .send({ roleCode: `${PREFIX}_B`, roleName: '또 고친 이름' })
      .expect(409);
    expect(stale.body.conflictCause).toBe('user');
  });

  it('⛔ 역할코드 중복은 400 이고 유일키 범위를 담는다', async () => {
    await create(`${PREFIX}_C`);

    const rejected = await request(app.getHttpServer())
      .post('/api/app/roles')
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .send({ roleCode: `${PREFIX}_C`, roleName: '같은 코드' })
      .expect(400);

    expect(rejected.body.errors[0]).toMatchObject({
      field: 'roleCode',
      code: 'UNIQUE_VIOLATION',
      uniqueScope: ['roleCode'],
    });
  });

  it('⛔ 공백만으로는 채울 수 없다 — 계약이 두 칸에 그렇게 적었다', async () => {
    const rejected = await request(app.getHttpServer())
      .post('/api/app/roles')
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .send({ roleCode: '   ', roleName: '\t' })
      .expect(400);

    expect(rejected.body.errors.map((e: { field: string }) => e.field)).toEqual([
      'roleCode',
      'roleName',
    ]);
    expect(rejected.body.errors[0].code).toBe('REQUIRED');
  });

  it('사용 중지·다시 사용이 목록 기본값을 가른다', async () => {
    const created = await create(`${PREFIX}_D`);

    await request(app.getHttpServer())
      .post(`/api/app/roles/${created.roleId}:deactivate`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .set('If-Match', '1')
      .expect(200);

    const defaults = await request(app.getHttpServer())
      .get(`/api/app/roles?q=${PREFIX}_D`)
      .set('Cookie', cookie)
      .expect(200);
    expect(defaults.body.items).toHaveLength(0);

    const included = await request(app.getHttpServer())
      .get(`/api/app/roles?q=${PREFIX}_D&includeInactive=true`)
      .set('Cookie', cookie)
      .expect(200);
    expect(included.body.items).toHaveLength(1);
    expect(included.body.items[0].isActive).toBe(false);

    await request(app.getHttpServer())
      .post(`/api/app/roles/${created.roleId}:activate`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .set('If-Match', '2')
      .expect(200);
  });

  // ── 역할 기능 권한 ──────────────────────────────────────────────────────

  it('⭐ 기능 권한을 통째로 교체한다 — 목록에 없는 것은 회수된다', async () => {
    const target = await create(`${PREFIX}_PERM`);

    const saved = await putPermissions(target.roleId, ['W-01-03', 'W-06-07']);
    const validate = validator('PUT /app/roles/{roleId}/permissions');
    expect(validate(saved.body)).toBe(true);
    expect(validate.errors ?? []).toEqual([]);
    expect(saved.body.items.map((i: { permissionCode: string }) => i.permissionCode)).toEqual([
      'W-01-03',
      'W-06-07',
    ]);

    const shrunk = await putPermissions(target.roleId, ['W-06-07']);
    expect(shrunk.body.items).toHaveLength(1);

    const cleared = await putPermissions(target.roleId, []);
    expect(cleared.body.items).toEqual([]);

    const read = await request(app.getHttpServer())
      .get(`/api/app/roles/${target.roleId}/permissions`)
      .set('Cookie', cookie)
      .expect(200);
    const readValidate = validator('GET /app/roles/{roleId}/permissions');
    expect(readValidate(read.body)).toBe(true);
    expect(read.body.items).toEqual([]);
  });

  it('⭐ 부여는 집합이라 중복을 접어 받는다', async () => {
    const target = await create(`${PREFIX}_PERM2`);
    const saved = await putPermissions(target.roleId, ['W-01-03', 'W-01-03', 'W-06-07']);

    expect(saved.body.items).toHaveLength(2);
  });

  it('⭐ 이미 저장된 W-CO-05 는 내려 주지 않고, 다음 저장에서 사라진다(omf-all-around#229)', async () => {
    const target = await create(`${PREFIX}_PERM4`);
    await putPermissions(target.roleId, ['W-01-03']);
    await prisma.role_permission.create({ data: { role_id: BigInt(target.roleId), permission_code: 'W-CO-05' } });

    const read = await request(app.getHttpServer())
      .get(`/api/app/roles/${target.roleId}/permissions`)
      .set('Cookie', cookie)
      .expect(200);
    expect(read.body.items.map((i: { permissionCode: string }) => i.permissionCode)).toEqual(['W-01-03']);

    // 격자는 받은 것만 다시 보낸다 — 400 없이 저장되고 숨은 줄도 함께 지워진다.
    await putPermissions(target.roleId, ['W-01-03']);
    expect(await prisma.role_permission.count({ where: { role_id: BigInt(target.roleId) } })).toBe(1);
  });

  it('⭐ 이미 저장된 P-02-08·P-02-09·P-02-13 도 내려 주지 않고, 다음 저장에서 사라진다(omf-all-around#293)', async () => {
    const target = await create(`${PREFIX}_PERM5`);
    await putPermissions(target.roleId, ['W-01-03']);
    await prisma.role_permission.createMany({
      data: ['P-02-08', 'P-02-09', 'P-02-13'].map((permission_code) => ({ role_id: BigInt(target.roleId), permission_code })),
    });

    const read = await request(app.getHttpServer())
      .get(`/api/app/roles/${target.roleId}/permissions`)
      .set('Cookie', cookie)
      .expect(200);
    expect(read.body.items.map((i: { permissionCode: string }) => i.permissionCode)).toEqual(['W-01-03']);

    await putPermissions(target.roleId, ['W-01-03']);
    expect(await prisma.role_permission.count({ where: { role_id: BigInt(target.roleId) } })).toBe(1);
  });

  it('⭐ 이미 저장된 W-06-14 도 내려 주지 않고, 다음 저장에서 사라진다(omf-all-around#328)', async () => {
    const target = await create(`${PREFIX}_PERM6`);
    await putPermissions(target.roleId, ['W-01-03']);
    await prisma.role_permission.create({ data: { role_id: BigInt(target.roleId), permission_code: 'W-06-14' } });

    const read = await request(app.getHttpServer())
      .get(`/api/app/roles/${target.roleId}/permissions`)
      .set('Cookie', cookie)
      .expect(200);
    expect(read.body.items.map((i: { permissionCode: string }) => i.permissionCode)).toEqual(['W-01-03']);

    await putPermissions(target.roleId, ['W-01-03']);
    expect(await prisma.role_permission.count({ where: { role_id: BigInt(target.roleId) } })).toBe(1);
  });

  it('⛔ 어휘 밖 권한 코드는 400 이고 몇 번째인지 짚는다', async () => {
    const target = await create(`${PREFIX}_PERM3`);

    const rejected = await request(app.getHttpServer())
      .put(`/api/app/roles/${target.roleId}/permissions`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .send({ permissionCodes: ['W-01-03', 'W-99-99'] })
      .expect(400);

    expect(rejected.body.errors[0]).toMatchObject({
      field: 'permissionCodes[1]',
      code: 'INVALID',
    });
  });

  it('⛔ 권한이 없으면 치환이 403 이고, 없는 역할은 404 다', async () => {
    await request(app.getHttpServer())
      .put(`/api/app/roles/${adminRoleId}/permissions`)
      .set('Cookie', noPermCookie)
      .set('Idempotency-Key', key())
      .send({ permissionCodes: [] })
      .expect(403);

    await request(app.getHttpServer())
      .get('/api/app/roles/999999999/permissions')
      .set('Cookie', cookie)
      .expect(404);
  });

  // ── 마지막 관리자 ───────────────────────────────────────────────────────

  it('⭐ 마지막 관리자 역할은 중지되지 않는다 — 400 LAST_ADMIN', async () => {
    // 시드 관리자가 같은 권한을 들고 있어 그대로는 「마지막」이 아니다. 그 계정을 잠시
    // 내려 검사 사용자만 관리자인 상태를 만든다 — API 를 거치지 않으므로 판정을 안 탄다.
    const others = await deactivateOtherAdmins();

    try {
      const rejected = await request(app.getHttpServer())
        .post(`/api/app/roles/${adminRoleId}:deactivate`)
        .set('Cookie', cookie)
        .set('Idempotency-Key', key())
        .set('If-Match', '1')
        .expect(400);
      expect(rejected.body.errors[0].code).toBe('LAST_ADMIN');

      // ⛔ 막혔으면 «되돌아가» 있어야 한다 — 트랜잭션이 통째로 취소되므로 버전도 그대로다.
      const after = await request(app.getHttpServer())
        .get(`/api/app/roles/${adminRoleId}`)
        .set('Cookie', cookie)
        .expect(200);
      expect(after.body.role.isActive).toBe(true);
      expect(after.headers.etag).toBe('1');
    } finally {
      await restoreAdmins(others);
    }
  });

  it('⭐ 중지는 관리자 자물쇠를 «지나간다» — 안 그러면 동시 저장이 서로를 못 본다', async () => {
    // READ COMMITTED 에서 A 가 역할 하나를 내리고 세는 사이 B 가 다른 역할을 내리고 세면,
    // 둘 다 상대의 미커밋 변경을 못 봐 각자 「아직 한 명 남았다」로 통과하고 0명이 된다.
    // HTTP 로 둘을 동시에 쏘는 검사는 «겹치지 않으면» 그냥 통과해 버려 아무것도 못 가른다.
    // 그래서 자물쇠 자체를 잡아 두고, 중지가 그 앞에 서는지를 본다.
    const target = await create(`${PREFIX}_LOCK`);
    let released = false;

    const blocker = prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SELECT pg_advisory_xact_lock(20260901::bigint)');
      await new Promise((resolve) => setTimeout(resolve, 400));
      released = true;
    });
    // 요청이 자물쇠 앞에 서도록 먼저 잡히게 둔다.
    await new Promise((resolve) => setTimeout(resolve, 60));

    await request(app.getHttpServer())
      .post(`/api/app/roles/${target.roleId}:deactivate`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .set('If-Match', '1')
      .expect(200);

    // 자물쇠를 안 탔다면 400ms 를 기다릴 이유가 없어 released 가 아직 false 다.
    expect(released).toBe(true);
    await blocker;
  });

  it('⭐ 마지막 관리자의 관리 권한은 치환으로도 빠지지 않는다 — 400 LAST_ADMIN', async () => {
    const others = await deactivateOtherAdmins();
    try {
      const rejected = await request(app.getHttpServer())
        .put(`/api/app/roles/${adminRoleId}/permissions`)
        .set('Cookie', cookie)
        .set('Idempotency-Key', key())
        .send({ permissionCodes: ['W-01-03'] })
        .expect(400);
      expect(rejected.body.errors[0].code).toBe('LAST_ADMIN');

      // ⛔ 막혔으면 부여가 그대로 남아 있어야 한다 — 치환은 지우고 다시 넣기 때문이다.
      const after = await request(app.getHttpServer())
        .get(`/api/app/roles/${adminRoleId}/permissions`)
        .set('Cookie', cookie)
        .expect(200);
      expect(after.body.items.map((i: { permissionCode: string }) => i.permissionCode)).toEqual([
        'W-CO-02',
      ]);
    } finally {
      await restoreAdmins(others);
    }
  });

  it('관리자가 둘이면 하나를 중지할 수 있다', async () => {
    const spare = await prisma.role.create({
      data: { role_code: `${PREFIX}_ADMIN2`, role_name: '예비 관리자' },
    });
    await prisma.role_permission.create({
      data: { role_id: spare.role_id, permission_code: 'W-CO-02' },
    });
    const holder = await prisma.app_user.findUniqueOrThrow({ where: { login_id: HOLDER_ID } });
    await prisma.user_role.create({
      data: { app_user_id: holder.app_user_id, role_id: spare.role_id },
    });

    await request(app.getHttpServer())
      .post(`/api/app/roles/${Number(spare.role_id)}:deactivate`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .set('If-Match', '1')
      .expect(200);
  });

  // ── 게이트 ──────────────────────────────────────────────────────────────

  it('⛔ 권한이 없으면 목록·등록·전이가 403 이다', async () => {
    await request(app.getHttpServer())
      .get('/api/app/roles')
      .set('Cookie', noPermCookie)
      .expect(403);
    await request(app.getHttpServer())
      .post('/api/app/roles')
      .set('Cookie', noPermCookie)
      .set('Idempotency-Key', key())
      .send({ roleCode: `${PREFIX}_X`, roleName: '막힘' })
      .expect(403);
    await request(app.getHttpServer())
      .post(`/api/app/roles/${adminRoleId}:deactivate`)
      .set('Cookie', noPermCookie)
      .set('Idempotency-Key', key())
      .set('If-Match', '1')
      .expect(403);
  });

  it('⛔ 없는 역할은 404 다', async () => {
    await request(app.getHttpServer())
      .get('/api/app/roles/999999999')
      .set('Cookie', cookie)
      .expect(404);
    await request(app.getHttpServer())
      .post('/api/app/roles/999999999:deactivate')
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .set('If-Match', '1')
      .expect(404);
  });

  // ── 도우미 ──────────────────────────────────────────────────────────────

  async function putPermissions(
    roleId: number,
    permissionCodes: string[],
  ): Promise<{ body: { items: { permissionCode: string }[] } }> {
    const response = await request(app.getHttpServer())
      .put(`/api/app/roles/${roleId}/permissions`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .send({ permissionCodes })
      .expect(200);
    return { body: response.body };
  }

  /** 검사 사용자만 관리자인 상태를 만든다. API 를 거치지 않으므로 판정을 안 탄다. */
  async function deactivateOtherAdmins(): Promise<bigint[]> {
    const rows = await prisma.app_user.findMany({
      where: {
        is_active: true,
        login_id: { not: LOGIN_ID },
        user_role: {
          some: {
            role: { is_active: true, role_permission: { some: { permission_code: 'W-CO-02' } } },
          },
        },
      },
      select: { app_user_id: true },
    });
    const ids = rows.map((row) => row.app_user_id);
    await prisma.app_user.updateMany({
      where: { app_user_id: { in: ids } },
      data: { is_active: false },
    });
    return ids;
  }

  async function restoreAdmins(ids: bigint[]): Promise<void> {
    await prisma.app_user.updateMany({
      where: { app_user_id: { in: ids } },
      data: { is_active: true },
    });
  }

  async function create(roleCode: string): Promise<{ roleId: number }> {
    const response = await request(app.getHttpServer())
      .post('/api/app/roles')
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .send({ roleCode, roleName: roleCode })
      .expect(201);
    const validate = validator('POST /app/roles');
    expect(validate(response.body)).toBe(true);
    expect(validate.errors ?? []).toEqual([]);
    return { roleId: response.body.roleId };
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

  async function cleanup(): Promise<void> {
    for (const id of [LOGIN_ID, NOPERM_ID, HOLDER_ID]) {
      const target = await prisma.app_user.findUnique({ where: { login_id: id } });
      if (!target) continue;
      await prisma.idempotency_record.deleteMany({ where: { app_user_id: target.app_user_id } });
      await prisma.user_role.deleteMany({ where: { app_user_id: target.app_user_id } });
      await prisma.user_credential.deleteMany({ where: { app_user_id: target.app_user_id } });
      await prisma.app_user.delete({ where: { app_user_id: target.app_user_id } });
    }
    const roles = await prisma.role.findMany({
      where: { role_code: { startsWith: PREFIX } },
      select: { role_id: true },
    });
    const ids = roles.map((row) => row.role_id);
    await prisma.user_role.deleteMany({ where: { role_id: { in: ids } } });
    await prisma.role_permission.deleteMany({ where: { role_id: { in: ids } } });
    await prisma.role.deleteMany({ where: { role_id: { in: ids } } });
  }
});
