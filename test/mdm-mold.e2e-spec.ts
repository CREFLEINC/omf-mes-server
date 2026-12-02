/**
 * 툴(금형) 마스터 — 화면 `W-05-13`, 목록은 `W-05-02`(예방보전 도래 조회)가 함께 쓴다.
 *
 * 표준 마스터 패턴 위에 이 마스터만의 것 셋을 얹는다 — 저장하지 않는 도출값(예방보전
 * 도래·초과율), 필터 전체를 세는 요약, 라벨 발행이 코드를 잠그는 갈래.
 */
import { INestApplication } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Test } from '@nestjs/testing';
import Ajv2020, { ValidateFunction } from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';

import { Workbook } from 'exceljs';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { hashPassword } from '../src/auth/password';
import { MOLD_REFERRERS } from '../src/mdm/mold/mold.service';
import { PrismaService } from '../src/prisma/prisma.service';

const LOGIN_ID = 'e2e-mdmmold-probe';
const NOPERM_ID = 'e2e-mdmmold-noperm';
const PASSWORD = '툴-검사-비밀번호';
const PREFIX = 'MDMMOLD';
const ROLE = 'E2E_MDMMOLD';
/** 목록·상세·쓰기가 서로 다른 화면 권한을 요구한다 — 가드는 「하나라도 있으면」이다. */
const PERMISSIONS = ['W-05-13', 'W-05-02', 'P-02-03'];

function validator(operation: string, status = 200): ValidateFunction {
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

/** 공장 로컬 오늘에서 며칠 떨어진 날. 도래 판정이 서버 날짜가 아닌 공장 날짜를 본다. */
function daysFromToday(timezone: string, days: number): Date {
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
  const [y, m, d] = today.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days));
}

describe('툴 마스터 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let cookie: string[];
  let noPermCookie: string[];
  let plantId: number;
  let plantCode: string;
  let timezone: string;
  let userId: bigint;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);

    await cleanup();
    // 시드 공장 — 병렬로 도는 다른 스위트가 공장을 잠깐 더 만든다. 그래서 엑셀도 공장 열을 싣는다(공장이 둘 이상이면 필수).
    const plant = await prisma.plant.findFirstOrThrow({ orderBy: { plant_id: 'asc' } });
    plantId = Number(plant.plant_id);
    plantCode = plant.plant_code;
    timezone = plant.timezone_code;

    const user = await prisma.app_user.create({
      data: { login_id: LOGIN_ID, user_name: '툴검사', status_code: 'EMPLOYED' },
    });
    userId = user.app_user_id;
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

    const role = await prisma.role.create({ data: { role_code: ROLE, role_name: '툴검사용' } });
    await prisma.role_permission.createMany({
      data: PERMISSIONS.map((permission_code) => ({ role_id: role.role_id, permission_code })),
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

  it('⭐ 참조 목록이 DB 의 FK 와 정확히 같다 — 일곱 곳이다', async () => {
    const rows = await prisma.$queryRawUnsafe<{ table: string; column: string }[]>(`
      SELECT n.nspname || '.' || r.relname AS "table",
             (SELECT a.attname FROM unnest(c.conkey) k
                JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k) AS "column"
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.confrelid
      JOIN pg_namespace tn ON tn.oid = t.relnamespace
      JOIN pg_class r ON r.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = r.relnamespace
      WHERE c.contype = 'f' AND tn.nspname = 'mdm' AND t.relname = 'mold'
    `);
    const actual = rows.map((row) => `${row.table}.${row.column}`).sort();
    expect(MOLD_REFERRERS.map(([t, c]) => `${t}.${c}`).sort()).toEqual(actual);
  });

  it('목록이 계약 스키마를 만족한다', async () => {
    await create(`${PREFIX}-LIST`);
    const list = await request(app.getHttpServer())
      .get(`/api/mdm/molds?plantId=${plantId}`)
      .set('Cookie', cookie)
      .expect(200);

    const validate = validator('GET /mdm/molds');
    expect(validate(list.body)).toBe(true);
    expect(validate.errors ?? []).toEqual([]);
    expect(list.body.summary.pmNearThresholdPercent).toBe(90);
  });

  it('⛔ 권한이 없으면 등록이 403 이다', async () => {
    await request(app.getHttpServer())
      .post('/api/mdm/molds')
      .set('Cookie', noPermCookie)
      .set('Idempotency-Key', key())
      .send(body(`${PREFIX}-X`))
      .expect(403);
  });

  it('⭐ 등록하고 상세가 계약 스키마·ETag·editability 를 준다', async () => {
    const { id, etag } = await create(`${PREFIX}-A`);

    const detail = await request(app.getHttpServer())
      .get(`/api/mdm/molds/${id}`)
      .set('Cookie', cookie)
      .expect(200);

    const validate = validator('GET /mdm/molds/{moldId}');
    expect(validate(detail.body)).toBe(true);
    expect(validate.errors ?? []).toEqual([]);
    expect(etag).toMatch(/^\d+$/);
    expect(detail.body.mold).toMatchObject({
      moldCode: `${PREFIX}-A`,
      toolTypeCode: 'MOLD',
      statusCode: 'IN_SERVICE',
      isActive: true,
    });
    expect(detail.body.labelIssueCount).toBe(0);
    expect(detail.body.editability).toEqual({
      codeEditable: true,
      reason: 'EDITABLE',
      referenceCount: 0,
    });
  });

  it('⛔ 마스터에 없는 도구 유형은 400 이다', async () => {
    const rejected = await request(app.getHttpServer())
      .post('/api/mdm/molds')
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .send({ ...body(`${PREFIX}-BADTYPE`), toolTypeCode: '없는유형' })
      .expect(400);
    expect(rejected.body.errors[0]).toMatchObject({ field: 'toolTypeCode', code: 'INVALID' });
  });

  it('⛔ 날짜 주기는 간격과 단위가 짝이다', async () => {
    const rejected = await request(app.getHttpServer())
      .post('/api/mdm/molds')
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .send({ ...body(`${PREFIX}-PAIR`), pmCycleInterval: 6 })
      .expect(400);
    expect(rejected.body.errors[0]).toMatchObject({ field: 'pmCycleUnitCode', code: 'PAIR' });
  });

  it('⭐ 적정타수가 비면 사용가능타수·사용률이 null 이다 — 0 으로 채우지 않는다', async () => {
    const { id } = await create(`${PREFIX}-NOCRIT`);
    const mold = await moldOf(id);
    expect(mold.guaranteedShotCount).toBeNull();
    expect(mold.availableShotCount).toBeNull();
    expect(mold.shotUsageRatio).toBeNull();
    expect(mold.pmDue).toBe(false);
  });

  it('⭐ 타발수 축은 누계가 적정타수에 닿으면 도래한다 — pmDueAxisCode 가 SHOT 이다', async () => {
    const { id } = await create(`${PREFIX}-SHOT`, {
      guaranteedShotCount: 1000,
      pmTriggerTypeCode: 'SHOT',
    });
    const fresh = await moldOf(id);
    expect(fresh).toMatchObject({ pmDue: false, availableShotCount: 1000, shotUsageRatio: 0 });
    // 도래하지 않은 축은 칸째 빠진다 — 계약 스키마의 enum 이 null 을 받지 않는다.
    expect(fresh.pmDueAxisCode).toBeUndefined();

    // 누계는 실적이 정한다 — 계약이 쓰기로 받지 않으므로 표를 직접 민다.
    await prisma.mold.update({
      where: { mold_id: id },
      data: { current_shot_count: 1025 },
    });
    expect(await moldOf(id)).toMatchObject({
      pmDue: true,
      pmDueAxisCode: 'SHOT',
      availableShotCount: -25,
      shotUsageRatio: 102.5,
    });
  });

  it('⭐ 날짜 축은 다음 예정일이 공장 로컬 오늘을 지나면 도래한다 — pmDueAxisCode 가 DATE 다', async () => {
    const { id } = await create(`${PREFIX}-DATE`, {
      pmTriggerTypeCode: 'DATE',
      pmCycleInterval: 1,
      pmCycleUnitCode: 'MONTH',
    });
    // 기준일은 예방보전 실적이 정한다 — 아직 그 경로가 없어 표를 직접 민다.
    await prisma.mold.update({
      where: { mold_id: id },
      data: { last_pm_date: daysFromToday(timezone, -40) },
    });
    const due = await moldOf(id);
    expect(due).toMatchObject({ pmDue: true, pmDueAxisCode: 'DATE' });
    expect(due.nextPmDate).not.toBeNull();

    await prisma.mold.update({
      where: { mold_id: id },
      data: { last_pm_date: daysFromToday(timezone, -1) },
    });
    const notDue = await moldOf(id);
    expect(notDue.pmDue).toBe(false);
    expect(notDue.pmDueAxisCode).toBeUndefined();
  });

  it('⭐ 판정 기준이 NONE 이면 어떤 축도 도래하지 않는다', async () => {
    const { id } = await create(`${PREFIX}-NONE`, { guaranteedShotCount: 10 });
    await prisma.mold.update({
      where: { mold_id: id },
      data: { current_shot_count: 999, last_pm_date: daysFromToday(timezone, -400) },
    });
    const never = await moldOf(id);
    expect(never).toMatchObject({ pmTriggerTypeCode: 'NONE', pmDue: false });
    expect(never.pmDueAxisCode).toBeUndefined();
  });

  it('⭐ 요약은 페이지가 아니라 필터 전체를 센다 — pmDueOnly 는 요약에 걸지 않는다', async () => {
    const q = `${PREFIX}-SUM`;
    const overdue = await create(`${q}-1`, { guaranteedShotCount: 100, pmTriggerTypeCode: 'SHOT' });
    const near = await create(`${q}-2`, { guaranteedShotCount: 100, pmTriggerTypeCode: 'SHOT' });
    await create(`${q}-3`); // 적정타수·주기가 둘 다 비어 판정이 서지 않는다
    await prisma.mold.update({ where: { mold_id: overdue.id }, data: { current_shot_count: 120 } });
    await prisma.mold.update({ where: { mold_id: near.id }, data: { current_shot_count: 95 } });

    const all = await list(`q=${q}`);
    expect(all.summary).toEqual({
      pmDueCount: 1,
      // 도래한 것도 임계를 넘었으므로 함께 센다.
      pmNearCount: 2,
      criteriaMissingCount: 1,
      pmNearThresholdPercent: 90,
    });
    expect(all.items).toHaveLength(3);

    const dueOnly = await list(`q=${q}&pmDueOnly=true`);
    expect(dueOnly.items.map((m) => m.moldId)).toEqual([overdue.id]);
    // ⛔ 목록은 좁아져도 요약은 그대로다 — 걸면 「임박」이 항상 0 이 된다(계약).
    expect(dueOnly.summary).toEqual(all.summary);
  });

  it('⭐ 초과율 높은 순 정렬이 산출 불가를 뒤로 보낸다', async () => {
    const q = `${PREFIX}-SORT`;
    const low = await create(`${q}-1`, { guaranteedShotCount: 100 });
    const high = await create(`${q}-2`, { guaranteedShotCount: 100 });
    const unknown = await create(`${q}-3`);
    await prisma.mold.update({ where: { mold_id: low.id }, data: { current_shot_count: 10 } });
    await prisma.mold.update({ where: { mold_id: high.id }, data: { current_shot_count: 90 } });

    const sorted = await list(`q=${q}&sort=SHOT_USAGE_DESC`);
    expect(sorted.items.map((m) => m.moldId)).toEqual([high.id, low.id, unknown.id]);
  });

  it('⭐ 열린 보전오더로 거른다 — 완료·취소는 열린 것이 아니다', async () => {
    const q = `${PREFIX}-ORDER`;
    const open = await create(`${q}-1`);
    const closed = await create(`${q}-2`);
    await order(open.id, 'ISSUED');
    await order(closed.id, 'DONE');

    expect((await list(`q=${q}&withOpenMaintenanceOrder=true`)).items.map((m) => m.moldId)).toEqual([
      open.id,
    ]);
    expect(
      (await list(`q=${q}&withOpenMaintenanceOrder=false`)).items.map((m) => m.moldId),
    ).toEqual([closed.id]);
  });

  it('⭐ 라벨이 발행되면 참조가 0이어도 코드가 잠긴다 — LABEL_ISSUED', async () => {
    const { id, etag } = await create(`${PREFIX}-LABEL`);
    await prisma.document_issue_log.create({
      data: {
        document_type_code: 'TOOL_LABEL',
        target_type_code: 'MOLD',
        target_id: id,
        issued_by: userId,
      },
    });

    const detail = await detailOf(id);
    expect(detail.editability).toEqual({
      codeEditable: false,
      reason: 'LABEL_ISSUED',
      referenceCount: 0,
    });
    expect(detail.labelIssueCount).toBe(1);

    const rejected = await request(app.getHttpServer())
      .put(`/api/mdm/molds/${id}`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .set('If-Match', etag)
      .send(body(`${PREFIX}-LABEL2`))
      .expect(400);
    expect(rejected.body.errors[0]).toMatchObject({ field: 'moldCode', code: 'STATE_LOCKED' });
  });

  it('⭐ 코드 변경이 먼저 잠그면 변경 뒤 TOOL_LABEL 발행이 새 코드에 직렬화된다', async () => {
    const before = `${PREFIX}-RACE-U`;
    const after = `${before}-NEW`;
    const { id, etag } = await create(before);
    const blocker = await blockMold(id);

    try {
      const update = updateMold(id, etag, after).then((response) => response);
      await waitForBlockedMoldQuery('%mold_code%FOR NO KEY UPDATE%');
      const issue = issueToolLabel(id, `${PREFIX}-RACE-U`).then((response) => response);
      await waitForBlockedMoldQuery('%mold_id AS target_id%FOR NO KEY UPDATE%');
      blocker.release();

      const [updated, issued] = await Promise.all([update, issue]);
      expect(updated.status).toBe(200);
      expect(issued.status).toBe(201);
      expect((await moldOf(id)).moldCode).toBe(after);
      expect(await toolLabelCount(id)).toBe(1);
    } finally {
      blocker.release();
      await blocker.done;
    }
  });

  it('⭐ TOOL_LABEL 발행이 먼저 잠그면 뒤의 코드 변경은 발행 이력을 보고 거부된다', async () => {
    const before = `${PREFIX}-RACE-I`;
    const after = `${before}-NEW`;
    const { id, etag } = await create(before);
    const blocker = await blockMold(id);

    try {
      const issue = issueToolLabel(id, `${PREFIX}-RACE-I`).then((response) => response);
      await waitForBlockedMoldQuery('%mold_id AS target_id%FOR NO KEY UPDATE%');
      const update = updateMold(id, etag, after).then((response) => response);
      await waitForBlockedMoldQuery('%mold_code%FOR NO KEY UPDATE%');
      blocker.release();

      const [issued, rejected] = await Promise.all([issue, update]);
      expect(issued.status).toBe(201);
      expect(rejected.status).toBe(400);
      expect(rejected.body.errors[0]).toMatchObject({
        field: 'moldCode',
        code: 'STATE_LOCKED',
      });
      expect((await moldOf(id)).moldCode).toBe(before);
      expect(await toolLabelCount(id)).toBe(1);
    } finally {
      blocker.release();
      await blocker.done;
    }
  });

  it('⭐ 참조가 붙으면 코드가 잠기고 코드 변경은 400, 이름 변경은 된다 — REFERENCED', async () => {
    const { id, etag } = await create(`${PREFIX}-REF`);
    await order(id, 'ISSUED');

    const detail = await detailOf(id);
    expect(detail.editability).toEqual({
      codeEditable: false,
      reason: 'REFERENCED',
      referenceCount: 1,
    });

    const rejected = await request(app.getHttpServer())
      .put(`/api/mdm/molds/${id}`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .set('If-Match', etag)
      .send(body(`${PREFIX}-REF2`))
      .expect(400);
    expect(rejected.body.errors[0]).toMatchObject({ field: 'moldCode', code: 'STATE_LOCKED' });

    const renamed = await request(app.getHttpServer())
      .put(`/api/mdm/molds/${id}`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .set('If-Match', etag)
      .send({ ...body(`${PREFIX}-REF`), moldName: '이름만 고침' })
      .expect(200);
    expect(renamed.body.moldName).toBe('이름만 고침');
  });

  it('⭐ 수정이 If-Match 를 쓰고, 낡은 값은 409 STALE_VERSION 이다', async () => {
    const { id, etag } = await create(`${PREFIX}-V`);

    const updated = await request(app.getHttpServer())
      .put(`/api/mdm/molds/${id}`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .set('If-Match', etag)
      .send({ ...body(`${PREFIX}-V2`), cavityCount: 8 })
      .expect(200);
    expect(updated.body).toMatchObject({ moldCode: `${PREFIX}-V2`, cavityCount: 8 });
    expect(Number(updated.headers.etag)).toBe(Number(etag) + 1);

    const stale = await request(app.getHttpServer())
      .put(`/api/mdm/molds/${id}`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .set('If-Match', etag)
      .send(body(`${PREFIX}-V2`))
      .expect(409);
    expect(stale.body.conflictCause).toBe('user');
  });

  it('⭐ 사용 캐비티 — 줄이면 그 값, 캐비티 수와 같으면 전부 사용이라 뒤에 캐비티 수를 따라간다 · 캐비티보다 크면 400 (사용자 2026-12-02)', async () => {
    const { id } = await create(`${PREFIX}-AC`);
    const put = async (extra: object, status = 200) => {
      const current = await request(app.getHttpServer()).get(`/api/mdm/molds/${id}`).set('Cookie', cookie).expect(200);
      const { plantId: _plant, moldCode: _code, ...update } = body(`${PREFIX}-AC`, extra);
      return request(app.getHttpServer())
        .put(`/api/mdm/molds/${id}`)
        .set('Cookie', cookie)
        .set('Idempotency-Key', key())
        .set('If-Match', current.headers.etag)
        .send(update)
        .expect(status);
    };
    const reduced = await put({ activeCavityCount: 3, activeCavityReason: '4번 캐비티 막힘' });
    expect(validator('PUT /mdm/molds/{moldId}', 200)(reduced.body)).toBe(true);
    expect(reduced.body).toMatchObject({ cavityCount: 4, activeCavityCount: 3, activeCavityReason: '4번 캐비티 막힘' });
    /* 생략하면 지금 사용 캐비티(3)를 유지한다 — 캐비티 수를 그보다 줄이면 400. */
    expect((await put({ cavityCount: 2 }, 400)).body.errors[0]).toMatchObject({ field: 'activeCavityCount', code: 'RANGE' });
    expect((await put({ cavityCount: 6 })).body).toMatchObject({ cavityCount: 6, activeCavityCount: 3 });
    /* 캐비티 수와 같은 값은 전부 사용 — 캐비티 수를 고치면 따라간다. */
    await put({ cavityCount: 6, activeCavityCount: 6, activeCavityReason: null });
    expect((await put({ cavityCount: 8 })).body).toMatchObject({ cavityCount: 8, activeCavityCount: 8, activeCavityReason: null });

    const over = await request(app.getHttpServer())
      .post('/api/mdm/molds')
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .send(body(`${PREFIX}-AC2`, { activeCavityCount: 5 }))
      .expect(400);
    expect(over.body.errors[0]).toMatchObject({ field: 'activeCavityCount', code: 'RANGE' });
  });

  it('⛔ 같은 공장에 같은 코드를 두 번 넣을 수 없다 — 409 가 아니라 400 이다', async () => {
    await create(`${PREFIX}-DUP`);
    const rejected = await request(app.getHttpServer())
      .post('/api/mdm/molds')
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .send(body(`${PREFIX}-DUP`))
      .expect(400);
    expect(rejected.body.errors[0]).toMatchObject({
      field: 'moldCode',
      code: 'UNIQUE_VIOLATION',
      uniqueScope: ['plantId', 'moldCode'],
    });
  });

  it('⭐ 사용 중지는 감추기만 한다 — 재개하면 다시 보인다', async () => {
    const { id, etag } = await create(`${PREFIX}-OFF`);

    const off = await act(id, 'deactivate', etag);
    expect(off.body.isActive).toBe(false);
    // 자산 상태는 그대로다 — 중지와 폐기는 «다른 축»이다(B-16).
    expect(off.body.statusCode).toBe('IN_SERVICE');

    expect((await list(`q=${PREFIX}-OFF`)).items.map((m) => m.moldId)).not.toContain(id);
    expect(
      (await list(`q=${PREFIX}-OFF&includeInactive=true`)).items.map((m) => m.moldId),
    ).toContain(id);

    const on = await act(id, 'activate', off.headers.etag);
    expect(on.body.isActive).toBe(true);
  });

  it('⭐ 폐기는 자산이 끝난 것이다 — 뒤에는 편집이 풀리지 않는다', async () => {
    const { id, etag } = await create(`${PREFIX}-DISP`);

    const disposed = await act(id, 'dispose', etag);
    expect(disposed.body).toMatchObject({ statusCode: 'DISPOSED', isActive: true });

    const rejected = await request(app.getHttpServer())
      .put(`/api/mdm/molds/${id}`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .set('If-Match', disposed.headers.etag)
      .send({ ...body(`${PREFIX}-DISP`), moldName: '고쳐 보기' })
      .expect(400);
    expect(rejected.body.errors[0]).toMatchObject({ scope: 'screen', code: 'STATE_LOCKED' });
  });

  it('⛔ 이미 폐기한 툴을 다시 폐기할 수 없다 — 상태기계가 가른다', async () => {
    const { id, etag } = await create(`${PREFIX}-TWICE`);
    const once = await act(id, 'dispose', etag);

    const rejected = await request(app.getHttpServer())
      .post(`/api/mdm/molds/${id}:dispose`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .set('If-Match', once.headers.etag)
      // ⛔ 400 이다 — 계약이 409 설명에 「업무 규칙 위반(상태 잠김·참조 존재)은 409 가
      // 아니라 400」이라 적었다. 409 봉투(ConflictResponse)는 저장 충돌 전용이다.
      .expect(400);
    expect(rejected.body.errors[0]).toMatchObject({ scope: 'screen', code: 'STATE_LOCKED' });
  });

  it('⭐ 엑셀 한 장이 성공·실패를 나눠 돌려준다 — 실패 행 순번이 자료 행 기준이다', async () => {
    const file = await workbook([
      ['공장코드', '툴코드', '툴명', '도구유형', '캐비티', '적정타수'],
      [plantCode, `${PREFIX}-XL1`, '엑셀로 들어온 금형', 'MOLD', 2, 300000],
      [plantCode, `${PREFIX}-XL2`, '유형이 틀린 행', '없는유형', 1, null],
      [plantCode, `${PREFIX}-XL3`, '지그', 'JIG', 1, null],
    ]);

    const result = await upload(file);
    expect(result.succeeded).toBe(2);
    // 머리글을 뺀 0부터의 순번이다 — 엑셀 행 번호(3)가 아니다(계약).
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]).toMatchObject({ index: 1, key: `${PREFIX}-XL2` });
    expect(result.failed[0].errors[0]).toMatchObject({ field: 'toolTypeCode', code: 'INVALID' });

    const loaded = await list(`q=${PREFIX}-XL`);
    expect(loaded.items).toHaveLength(2);
  });

  it('⭐ 올리기는 마스터 행만 만든다 — 라벨을 발행하지 않는다', async () => {
    const before = await prisma.document_issue_log.count({
      where: { document_type_code: 'TOOL_LABEL' },
    });
    const result = await upload(await workbook([
      ['공장코드', '툴코드', '툴명'],
      [plantCode, `${PREFIX}-NOLABEL`, '라벨 없이 들어온다'],
    ]));

    expect(result.succeeded).toBe(1);

    expect(
      await prisma.document_issue_log.count({ where: { document_type_code: 'TOOL_LABEL' } }),
    ).toBe(before);
  });

  it('⛔ 읽을 수 없는 파일은 400 이다', async () => {
    const rejected = await request(app.getHttpServer())
      .post('/api/mdm/molds:import')
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .attach('file', Buffer.from('엑셀이 아니다'), 'tools.xlsx')
      .expect(400);
    expect(rejected.body.errors[0]).toMatchObject({ scope: 'screen' });
  });

  it('⛔ 머리글에 코드·명칭 열이 없으면 읽을 수 없다', async () => {
    const file = await workbook([
      ['알 수 없는 열', '또 다른 열'],
      ['가', '나'],
    ]);
    await request(app.getHttpServer())
      .post('/api/mdm/molds:import')
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .attach('file', file, 'tools.xlsx')
      .expect(400);
  });

  it('⛔ 없는 공장 id 는 400 이다 — 500 으로 새지 않는다', async () => {
    const rejected = await request(app.getHttpServer())
      .post('/api/mdm/molds')
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .send({ ...body(`${PREFIX}-NOPLANT`), plantId: 999999999 })
      .expect(400);
    // FK 제약 이름(`mold_plant_id_fkey`)에서 되뽑은 필드다 — 화면이 그 칸에 줄을 긋는다.
    expect(rejected.body.errors[0]).toMatchObject({ field: 'plantId', code: 'INVALID' });
  });

  it('⛔ 없는 툴은 404 다', async () => {
    await request(app.getHttpServer())
      .get('/api/mdm/molds/999999999')
      .set('Cookie', cookie)
      .expect(404);
  });

  // ── 도우미 ──────────────────────────────────────────────────────────────

  function body(moldCode: string, extra: object = {}): Record<string, unknown> {
    return {
      plantId,
      moldCode,
      moldName: moldCode,
      // 시드 TOOL_TYPE(MOLD·JIG·OTHER).
      toolTypeCode: 'MOLD',
      cavityCount: 4,
      ...extra,
    };
  }

  async function create(
    moldCode: string,
    extra: object = {},
  ): Promise<{ id: number; etag: string }> {
    const created = await request(app.getHttpServer())
      .post('/api/mdm/molds')
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .send(body(moldCode, extra))
      .expect(201);
    const validate = validator('POST /mdm/molds', 201);
    expect(validate(created.body)).toBe(true);
    expect(validate.errors ?? []).toEqual([]);
    return { id: created.body.moldId, etag: (await detailOf(created.body.moldId)).etag };
  }

  function updateMold(id: number, etag: string, moldCode: string): request.Test {
    return request(app.getHttpServer())
      .put(`/api/mdm/molds/${id}`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .set('If-Match', etag)
      .send(body(moldCode));
  }

  function issueToolLabel(id: number, remarks: string): request.Test {
    return request(app.getHttpServer())
      .post('/api/app/document-issues')
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .send({
        documentTypeCode: 'TOOL_LABEL',
        targets: [{ targetTypeCode: 'MOLD', targetId: id }],
        remarks,
      });
  }

  function toolLabelCount(id: number): Promise<number> {
    return prisma.document_issue_log.count({
      where: {
        document_type_code: 'TOOL_LABEL',
        target_type_code: 'MOLD',
        target_id: id,
      },
    });
  }

  async function blockMold(id: number): Promise<{
    release: () => void;
    done: Promise<void>;
  }> {
    let unlock = (): void => undefined;
    let locked = (): void => undefined;
    const released = new Promise<void>((resolve) => (unlock = resolve));
    const acquired = new Promise<void>((resolve) => (locked = resolve));
    let releasedOnce = false;
    const done = prisma.$transaction(async (tx) => {
      await tx.$queryRaw(Prisma.sql`
        SELECT mold_id FROM mdm.mold
        WHERE mold_id=${BigInt(id)}
        FOR NO KEY UPDATE`);
      locked();
      await released;
    });
    await acquired;
    return {
      release: () => {
        if (releasedOnce) return;
        releasedOnce = true;
        unlock();
      },
      done,
    };
  }

  async function waitForBlockedMoldQuery(pattern: string): Promise<void> {
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      const rows = await prisma.$queryRaw<{ waiting: boolean }[]>(Prisma.sql`
        SELECT EXISTS (
          SELECT 1 FROM pg_stat_activity
          WHERE datname=current_database()
            AND pid <> pg_backend_pid()
            AND wait_event_type='Lock'
            AND query LIKE ${pattern}
        ) AS waiting`);
      if (rows[0]?.waiting) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`금형 잠금 대기를 관측하지 못했습니다: ${pattern}`);
  }

  /** 상태 액션 하나. 전부 `Idempotency-Key` + `If-Match` 를 요구한다(계약). */
  async function act(id: number, action: string, etag: string): Promise<request.Response> {
    return request(app.getHttpServer())
      .post(`/api/mdm/molds/${id}:${action}`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .set('If-Match', etag)
      .expect(200);
  }

  async function detailOf(
    id: number,
  ): Promise<{ etag: string; editability: Record<string, unknown>; labelIssueCount: number }> {
    const detail = await request(app.getHttpServer())
      .get(`/api/mdm/molds/${id}`)
      .set('Cookie', cookie)
      .expect(200);
    return {
      etag: detail.headers.etag,
      editability: detail.body.editability,
      labelIssueCount: detail.body.labelIssueCount,
    };
  }

  async function moldOf(id: number): Promise<Record<string, unknown>> {
    const detail = await request(app.getHttpServer())
      .get(`/api/mdm/molds/${id}`)
      .set('Cookie', cookie)
      .expect(200);
    return detail.body.mold;
  }

  async function list(
    query: string,
  ): Promise<{ items: { moldId: number }[]; summary: Record<string, number> }> {
    const response = await request(app.getHttpServer())
      .get(`/api/mdm/molds?${query}`)
      .set('Cookie', cookie)
      .expect(200);
    const validate = validator('GET /mdm/molds');
    expect(validate(response.body)).toBe(true);
    expect(validate.errors ?? []).toEqual([]);
    return response.body;
  }

  /** 툴을 가리키는 보전오더 하나. 대상 다형이라 판별자와 mold_id 를 함께 넣는다. */
  async function order(moldId: number, statusCode: string): Promise<void> {
    await prisma.maintenance_order.create({
      data: {
        maintenance_order_no: `${PREFIX}-${moldId}-${statusCode}`,
        target_type_code: 'MOLD',
        mold_id: moldId,
        order_type_code: 'PREVENTIVE',
        priority_code: 'NORMAL',
        status_code: statusCode,
      },
    });
  }

  /** 자료를 담은 엑셀 한 장. 현장 대장 대신 쓰는 최소 형태다. */
  async function workbook(rows: (string | number | null)[][]): Promise<Buffer> {
    const book = new Workbook();
    const sheet = book.addWorksheet('툴');
    for (const row of rows) sheet.addRow(row);
    return Buffer.from(await book.xlsx.writeBuffer());
  }

  async function upload(
    file: Buffer,
  ): Promise<{ succeeded: number; failed: { index: number; key?: string; errors: { field?: string; code: string }[] }[] }> {
    const response = await request(app.getHttpServer())
      .post('/api/mdm/molds:import')
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .attach('file', file, 'tools.xlsx')
      .expect(200);
    const validate = validator('POST /mdm/molds:import');
    expect(validate(response.body)).toBe(true);
    expect(validate.errors ?? []).toEqual([]);
    return response.body;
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
    await prisma.maintenance_order.deleteMany({
      where: { maintenance_order_no: { startsWith: PREFIX } },
    });
    const molds = await prisma.mold.findMany({
      where: { mold_code: { startsWith: PREFIX } },
      select: { mold_id: true },
    });
    await prisma.document_issue_log.deleteMany({
      where: { target_type_code: 'MOLD', target_id: { in: molds.map((m) => m.mold_id) } },
    });
    await prisma.mold.deleteMany({ where: { mold_code: { startsWith: PREFIX } } });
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
