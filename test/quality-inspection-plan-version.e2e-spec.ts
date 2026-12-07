/**
 * 검사기준 버전과 검사 항목.
 *
 * ⭐ 항목 전체 치환이 「행 교체」가 아니다 — `inspection_measurement` 가 NOT NULL FK 로
 * 참조하므로 지우고 다시 넣으면 측정 기록이 무너진다(계약).
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import Ajv2020, { ValidateFunction } from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { hashPassword } from '../src/auth/password';
import { REVISION_STATUS } from '../src/planning/revision-status';
import { siteToday } from '../src/planning/routing/routing.service';
import { PLAN_VERSION_REFERRERS } from '../src/quality/inspection-plan/inspection-plan-version.service';
import { PrismaService } from '../src/prisma/prisma.service';

const LOGIN_ID = 'e2e-iver-probe';
const NOPERM_ID = 'e2e-iver-noperm';
const PASSWORD = '검사버전-검사-비밀번호';
const PREFIX = 'E2E_IVER';
const ROLE = 'E2E_IVER_ROLE';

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

interface Item {
  inspectionItemSpecId: number;
  sequenceNo: number;
  inspectionItemName: string;
}

describe('검사기준 버전 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let cookie: string[];
  let noPermCookie: string[];
  let planCounter = 0;
  /** 수치 항목의 단위 — 수치(NUMERIC) 항목은 단위가 필수다(728969e6 · #1016). */
  let uomId = 0;
  const previousRoot = process.env.ATTACHMENT_STORAGE_ROOT;
  let root: string;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'e2e-iver-file-'));
    process.env.ATTACHMENT_STORAGE_ROOT = root;
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);

    await cleanup();
    const user = await prisma.app_user.create({
      data: { login_id: LOGIN_ID, user_name: '버전검사', status_code: 'EMPLOYED' },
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

    const role = await prisma.role.create({ data: { role_code: ROLE, role_name: '버전검사용' } });
    await prisma.role_permission.create({
      data: { role_id: role.role_id, permission_code: 'W-06-02' },
    });
    await prisma.user_role.create({
      data: { app_user_id: user.app_user_id, role_id: role.role_id },
    });
    cookie = await login();
    uomId = Number((await prisma.uom.findFirstOrThrow({ select: { uom_id: true } })).uom_id);
  });

  afterAll(async () => {
    await cleanup();
    await app.close();
    await rm(root, { recursive: true, force: true });
    if (previousRoot === undefined) delete process.env.ATTACHMENT_STORAGE_ROOT;
    else process.env.ATTACHMENT_STORAGE_ROOT = previousRoot;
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
      WHERE c.contype = 'f' AND tn.nspname = 'quality' AND t.relname = 'inspection_plan_version'
    `);
    const actual = rows.map((row) => `${row.table}.${row.column}`).sort();
    expect(PLAN_VERSION_REFERRERS.map(([t, c]) => `${t}.${c}`).sort()).toEqual(actual);
  });

  it('등록·목록·상세가 계약 스키마를 만족하고 상세가 ETag 를 준다', async () => {
    const planId = await createPlan();
    const versionId = await createVersion(planId);

    const list = await request(app.getHttpServer())
      .get(`/api/quality/inspection-plan-versions?inspectionPlanId=${planId}`)
      .set('Cookie', cookie)
      .expect(200);
    const listValidate = validator('GET /quality/inspection-plan-versions');
    expect(listValidate(list.body)).toBe(true);
    expect(listValidate.errors ?? []).toEqual([]);

    const detail = await request(app.getHttpServer())
      .get(`/api/quality/inspection-plan-versions/${versionId}`)
      .set('Cookie', cookie)
      .expect(200);
    const detailValidate = validator(
      'GET /quality/inspection-plan-versions/{inspectionPlanVersionId}',
    );
    expect(detailValidate(detail.body)).toBe(true);
    expect(detailValidate.errors ?? []).toEqual([]);
    expect(detail.headers.etag).toBe('1');
    expect(detail.body.inspectionPlanVersion.planVersion).toBe(1);
    expect(detail.body.inspectionPlanVersion.statusCode).toBe(REVISION_STATUS.DRAFT);
  });

  it('⭐⭐ 샘플 비율이 백분율이다 — 30 을 그대로 받는다', async () => {
    const planId = await createPlan();
    const versionId = await createVersion(planId, { samplingRatio: 30 });

    const detail = await request(app.getHttpServer())
      .get(`/api/quality/inspection-plan-versions/${versionId}`)
      .set('Cookie', cookie)
      .expect(200);
    // ⛔ 선행 마이그레이션 전에는 CHECK(0~1)가 이 저장을 막았다.
    expect(detail.body.inspectionPlanVersion.samplingRatio).toBe(30);

    // 100 을 넘으면 DB CHECK 가 막는다 — 계약도 maximum 100 이라 가드가 먼저 거른다.
    const tooBig = await request(app.getHttpServer())
      .post('/api/quality/inspection-plan-versions')
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .send({ ...versionBody(await createPlan()), samplingRatio: 101 })
      .expect(400);
    expect(tooBig.body.errors[0].code).toBe('RANGE');
  });

  /* omf-all-around#103 — 샘플링 방식과 비율(%)은 짝이다(장부 P-37). */
  it('⛔ 샘플 방식인데 비율이 없거나, 전수검사인데 비율이 있으면 400 samplingRatio 다', async () => {
    const post = (extra: Record<string, unknown>) =>
      createPlan().then((planId) =>
        request(app.getHttpServer())
          .post('/api/quality/inspection-plan-versions')
          .set('Cookie', cookie)
          .set('Idempotency-Key', key())
          .send({ ...versionBody(planId), ...extra }),
      );

    const noRatio = await post({ samplingRatio: null });
    expect(noRatio.status).toBe(400);
    expect(noRatio.body.errors[0]).toMatchObject({ field: 'samplingRatio', code: 'REQUIRED' });

    const fullWithRatio = await post({ samplingMethodCode: 'FULL_INSPECTION', samplingRatio: 10 });
    expect(fullWithRatio.status).toBe(400);
    expect(fullWithRatio.body.errors[0]).toMatchObject({ field: 'samplingRatio', code: 'INVALID' });

    expect((await post({ samplingMethodCode: 'FULL_INSPECTION', samplingRatio: null })).status).toBe(201);
  });

  /* omf-all-around#201 — 샘플은 비율(%) 또는 개수 중 하나다(장부 P-141). */
  it('⭐ 샘플 개수로만 정해도 되고, 비율과 함께 오면 400 samplingQty, 신규 버전이 개수를 물려받는다', async () => {
    const post = (extra: Record<string, unknown>) =>
      createPlan().then((planId) =>
        request(app.getHttpServer())
          .post('/api/quality/inspection-plan-versions')
          .set('Cookie', cookie)
          .set('Idempotency-Key', key())
          .send({ ...versionBody(planId), ...extra }),
      );

    const both = await post({ samplingRatio: 10, samplingQty: 5 });
    expect(both.status).toBe(400);
    expect(both.body.errors[0]).toMatchObject({ field: 'samplingQty', code: 'INVALID' });
    const fullWithQty = await post({ samplingMethodCode: 'FULL_INSPECTION', samplingRatio: null, samplingQty: 5 });
    expect(fullWithQty.body.errors[0]).toMatchObject({ field: 'samplingQty', code: 'INVALID' });

    const planId = await createPlan();
    const versionId = await createVersion(planId, { samplingRatio: null, samplingQty: 5 });
    const detail = await request(app.getHttpServer())
      .get(`/api/quality/inspection-plan-versions/${versionId}`)
      .set('Cookie', cookie)
      .expect(200);
    expect(detail.body.inspectionPlanVersion).toMatchObject({ samplingRatio: null, samplingQty: 5 });

    await putItems(versionId, [item(versionId, 1, 'A')]);
    await confirm(versionId);
    const created = await request(app.getHttpServer())
      .post(`/api/quality/inspection-plan-versions/${versionId}:new-revision`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .expect(201);
    expect(created.body.samplingQty).toBe(5);
  });

  it('⛔ 기준에 버전이 이미 있으면 등록이 400 이다 — 신규 버전은 다른 경로다', async () => {
    const planId = await createPlan();
    await createVersion(planId);

    const rejected = await request(app.getHttpServer())
      .post('/api/quality/inspection-plan-versions')
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .send(versionBody(planId))
      .expect(400);
    expect(rejected.body.errors[0]).toMatchObject({
      field: 'inspectionPlanId',
      code: 'UNIQUE_VIOLATION',
    });
  });

  // ── 검사 항목 ───────────────────────────────────────────────────────────

  it('⭐ 항목을 통째로 저장하고 순서대로 낸다', async () => {
    const versionId = await createVersion(await createPlan());

    const saved = await putItems(versionId, [item(versionId, 1, 'A'), item(versionId, 2, 'B')]);
    const validate = validator(
      'PUT /quality/inspection-plan-versions/{inspectionPlanVersionId}/items',
    );
    expect(validate(saved.body)).toBe(true);
    expect(validate.errors ?? []).toEqual([]);
    expect(saved.body.items.map((i: Item) => i.inspectionItemName)).toEqual(['A', 'B']);
  });

  it('⭐⭐ 순서를 맞바꿔도 «같은 행»이 남는다 — 측정 기록이 매달려 있다', async () => {
    const versionId = await createVersion(await createPlan());
    const before = (await putItems(versionId, [item(versionId, 1, 'A'), item(versionId, 2, 'B')]))
      .body.items;

    const swapped = await putItems(versionId, [
      { ...item(versionId, 1, 'B'), inspectionItemSpecId: before[1].inspectionItemSpecId },
      { ...item(versionId, 2, 'A'), inspectionItemSpecId: before[0].inspectionItemSpecId },
    ]);

    expect(swapped.body.items.map((i: Item) => i.inspectionItemName)).toEqual(['B', 'A']);
    expect(swapped.body.items.map((i: Item) => i.inspectionItemSpecId).sort()).toEqual(
      before.map((i: Item) => i.inspectionItemSpecId).sort(),
    );
  });

  it('⛔ 수집 채널이 연결된 검사 항목은 치환에서 뺄 수 없다', async () => {
    const versionId = await createVersion(await createPlan());
    const saved = await putItems(versionId, [item(versionId, 1, 'CHANNEL')]);
    const plant = await prisma.plant.findFirstOrThrow();
    const equipment = await prisma.equipment.create({
      data: {
        plant_id: plant.plant_id,
        equipment_code: `${PREFIX}-CHANNEL-EQ`,
        equipment_name: '수집 채널 참조 설비',
        equipment_type_code: 'MACHINE',
        status_code: 'IN_SERVICE',
      },
    });
    await prisma.collection_channel.create({
      data: {
        equipment_id: equipment.equipment_id,
        channel_key: `${PREFIX}-CHANNEL`,
        inspection_item_id: saved.body.items[0].inspectionItemSpecId,
      },
    });

    const rejected = await putItemsRaw(versionId, []);
    expect(rejected.status).toBe(400);
    expect(rejected.body.errors[0]).toMatchObject({ scope: 'screen', code: 'STATE_LOCKED' });
  });

  it('⛔ 같은 순서·상한<하한·남의 버전 항목은 400 이다', async () => {
    const versionId = await createVersion(await createPlan());

    const duplicated = await putItemsRaw(versionId, [
      item(versionId, 1, 'A'),
      item(versionId, 1, 'B'),
    ]);
    expect(duplicated.status).toBe(400);
    expect(duplicated.body.errors[0]).toMatchObject({
      field: 'items[1].sequenceNo',
      code: 'UNIQUE_VIOLATION',
    });

    const badLimits = await putItemsRaw(versionId, [
      { ...item(versionId, 1, 'A'), lowerLimit: 10, upperLimit: 5 },
    ]);
    expect(badLimits.status).toBe(400);
    expect(badLimits.body.errors[0]).toMatchObject({
      field: 'items[0].upperLimit',
      code: 'PAIR',
    });

    const foreign = await putItemsRaw(versionId, [
      { ...item(versionId, 1, 'A'), inspectionItemSpecId: 999999999 },
    ]);
    expect(foreign.status).toBe(400);
    expect(foreign.body.errors[0]).toMatchObject({
      field: 'items[0].inspectionItemSpecId',
      code: 'INVALID',
    });
  });

  // ── 상태 전이 ───────────────────────────────────────────────────────────

  it('⛔ 항목이 없으면 확정이 400 LINE_REQUIRED 다', async () => {
    const versionId = await createVersion(await createPlan());

    const rejected = await request(app.getHttpServer())
      .post(`/api/quality/inspection-plan-versions/${versionId}:confirm`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .expect(400);
    expect(rejected.body.errors[0].code).toBe('LINE_REQUIRED');
  });

  it('⭐ 확정 뒤에는 수정도 항목 저장도 400 STATE_LOCKED 다', async () => {
    const planId = await createPlan();
    const versionId = await createVersion(planId);
    await putItems(versionId, [item(versionId, 1, 'A')]);
    const confirmed = await confirm(versionId);
    // 계약 문자열로 고정한다 — 상수와 대조하면 상수가 틀려도 통과한다.
    expect(confirmed.body.statusCode).toBe('CONFIRMED');

    const update = await request(app.getHttpServer())
      .put(`/api/quality/inspection-plan-versions/${versionId}`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .set('If-Match', '2')
      .send(versionBody(planId))
      .expect(400);
    expect(update.body.errors[0].code).toBe('STATE_LOCKED');

    const items = await putItemsRaw(versionId, [item(versionId, 1, 'A')]);
    expect(items.status).toBe(400);
    expect(items.body.errors[0].code).toBe('STATE_LOCKED');
  });

  it('⭐⭐ 신규 버전이 설정과 항목을 함께 복제한다', async () => {
    const planId = await createPlan();
    const versionId = await createVersion(planId, { samplingRatio: 25, acceptanceNumber: 3 });
    const before = (
      await putItems(versionId, [item(versionId, 1, 'A'), item(versionId, 2, 'B')])
    ).body.items;
    await confirm(versionId);

    const created = await request(app.getHttpServer())
      .post(`/api/quality/inspection-plan-versions/${versionId}:new-revision`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .expect(201);
    const validate = validator(
      'POST /quality/inspection-plan-versions/{inspectionPlanVersionId}:new-revision',
      '201',
    );
    expect(validate(created.body)).toBe(true);
    expect(validate.errors ?? []).toEqual([]);
    expect(created.body.planVersion).toBe(2);
    expect(created.body.statusCode).toBe(REVISION_STATUS.DRAFT);
    // 샘플링·판정 설정을 물려받는다.
    expect(created.body.samplingRatio).toBe(25);
    expect(created.body.acceptanceNumber).toBe(3);

    const items = await request(app.getHttpServer())
      .get(`/api/quality/inspection-plan-versions/${created.body.inspectionPlanVersionId}/items`)
      .set('Cookie', cookie)
      .expect(200);
    expect(items.body.items).toHaveLength(2);
    // ⛔ 새 행이다 — 원본 항목 id 를 그대로 쓰면 두 버전이 한 행을 공유한다.
    expect(items.body.items.map((i: Item) => i.inspectionItemSpecId)).not.toEqual(
      before.map((i: Item) => i.inspectionItemSpecId),
    );
  });

  it('⭐ 검사 방법 글 — 등록 · 수정하고 신규 버전이 옮긴다, 생략은 그대로 · 공백은 비움 · 200자 넘으면 400(사용자 결정 2026-12-07)', async () => {
    const planId = await createPlan();
    const versionId = await createVersion(planId, { inspectionMethodText: 'Kiểm tra bằng mắt' });
    const put = (etag: number, extra: Record<string, unknown>) =>
      request(app.getHttpServer())
        .put(`/api/quality/inspection-plan-versions/${versionId}`)
        .set('Cookie', cookie)
        .set('Idempotency-Key', key())
        .set('If-Match', String(etag))
        .send({ ...versionBody(planId), ...extra });

    expect((await put(1, {}).expect(200)).body.inspectionMethodText).toBe('Kiểm tra bằng mắt');
    expect((await put(2, { inspectionMethodText: '   ' }).expect(200)).body.inspectionMethodText).toBeNull();
    const tooLong = await put(3, { inspectionMethodText: 'x'.repeat(201) }).expect(400);
    expect(tooLong.body.errors[0]).toMatchObject({ field: 'inspectionMethodText' });
    expect((await put(3, { inspectionMethodText: '치수 측정' }).expect(200)).body.inspectionMethodText).toBe('치수 측정');

    await putItems(versionId, [item(versionId, 1, 'A')]);
    await confirm(versionId);
    const created = await request(app.getHttpServer())
      .post(`/api/quality/inspection-plan-versions/${versionId}:new-revision`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .expect(201);
    expect(created.body.inspectionMethodText).toBe('치수 측정');
  });

  it('⭐ AQL 이 아닌 방식에도 AQL 값 · 검사 수준을 참고값으로 저장한다 — 판정에는 쓰지 않는다(inspection-aql-plan.spec)', async () => {
    const planId = await createPlan();
    const versionId = await createVersion(planId, {
      samplingMethodCode: 'SAMPLE_BY_UNIT',
      samplingRatio: null,
      samplingQty: 5,
      acceptanceNumber: 0,
      aqlValue: 0.65,
      aqlInspectionLevelCode: 'S-2',
    });
    const detail = await request(app.getHttpServer())
      .get(`/api/quality/inspection-plan-versions/${versionId}`)
      .set('Cookie', cookie)
      .expect(200);
    expect(detail.body.inspectionPlanVersion).toMatchObject({
      samplingMethodCode: 'SAMPLE_BY_UNIT',
      samplingQty: 5,
      acceptanceNumber: 0,
      aqlValue: 0.65,
      aqlInspectionLevelCode: 'S-2',
    });
  });

  it('⭐ 사용 중지는 확정에서만 되고, 재사용(omf-all-around#258)으로만 확정에 돌아온다', async () => {
    const versionId = await createVersion(await createPlan());
    await putItems(versionId, [item(versionId, 1, 'A')]);

    const tooEarly = await request(app.getHttpServer())
      .post(`/api/quality/inspection-plan-versions/${versionId}:obsolete`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .expect(400);
    expect(tooEarly.body.errors[0].code).toBe('STATE_LOCKED');

    await confirm(versionId);
    const obsoleted = await request(app.getHttpServer())
      .post(`/api/quality/inspection-plan-versions/${versionId}:obsolete`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .expect(200);
    expect(obsoleted.body.statusCode).toBe(REVISION_STATUS.OBSOLETE);

    for (const action of ['confirm', 'new-revision']) {
      await request(app.getHttpServer())
        .post(`/api/quality/inspection-plan-versions/${versionId}:${action}`)
        .set('Cookie', cookie)
        .set('Idempotency-Key', key())
        .expect(400);
    }

    const reactivated = await request(app.getHttpServer())
      .post(`/api/quality/inspection-plan-versions/${versionId}:reactivate`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .expect(200);
    expect(reactivated.body.statusCode).toBe(REVISION_STATUS.CONFIRMED);

    // 확정 버전은 재사용할 수 없다 — 사용 중지된 버전만.
    const again = await request(app.getHttpServer())
      .post(`/api/quality/inspection-plan-versions/${versionId}:reactivate`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .expect(400);
    expect(again.body.errors[0].code).toBe('STATE_LOCKED');
  });

  /* 사용자 결정 2026-11-30 — 적용 시작일·종료일은 처음 저장한 날·사용 중지한 날로 서버가 정한다. */
  describe('적용 기간', () => {
    it('⭐ 등록은 보낸 날짜를 무시하고 시작일을 현장 오늘로, 종료일을 비운다 — 수정은 두 날짜를 바꾸지 않는다', async () => {
      const before = siteToday();
      const planId = await createPlan();
      const versionId = await createVersion(planId);
      const created = await detail(versionId);
      expect(today(created.effectiveFrom, before)).toBe(true);
      expect(created.effectiveTo).toBeNull();

      // 오늘과 다른 날로 옮겨 두고 고친다 — 수정이 날짜를 다시 매기면 여기서 드러난다.
      await setDates(versionId, '2026-05-01', null);
      const updated = await request(app.getHttpServer())
        .put(`/api/quality/inspection-plan-versions/${versionId}`)
        .set('Cookie', cookie)
        .set('Idempotency-Key', key())
        .set('If-Match', '1')
        .send({ ...versionBody(planId), effectiveFrom: '2020-01-01', effectiveTo: '2020-02-01', samplingRatio: 20 })
        .expect(200);
      expect(updated.body).toMatchObject({
        samplingRatio: 20,
        effectiveFrom: '2026-05-01',
        effectiveTo: null,
      });
    });

    it('⭐ 신규 버전 발행은 원본 기간을 물려받지 않는다 — 시작일은 발행한 날, 종료일은 비운다', async () => {
      const before = siteToday();
      const versionId = await createVersion(await createPlan());
      await putItems(versionId, [textItem(versionId)]);
      await confirm(versionId);
      await setDates(versionId, '2026-05-01', '2099-12-31');

      const created = await request(app.getHttpServer())
        .post(`/api/quality/inspection-plan-versions/${versionId}:new-revision`)
        .set('Cookie', cookie)
        .set('Idempotency-Key', key())
        .expect(201);
      expect(today(created.body.effectiveFrom, before)).toBe(true);
      expect(created.body.effectiveTo).toBeNull();
    });

    it('⭐ 사용 중지하면 종료일이 현장 오늘이고 재사용하면 비운다 — 시작일이 앞날인 옛 버전은 시작일에 맞춘다', async () => {
      const before = siteToday();
      const versionId = await createVersion(await createPlan());
      await putItems(versionId, [textItem(versionId)]);
      await confirm(versionId);
      await setDates(versionId, '2026-05-01', null);

      await transition(versionId, 'obsolete');
      const obsoleted = await detail(versionId);
      expect(obsoleted.effectiveFrom).toBe('2026-05-01');
      expect(today(obsoleted.effectiveTo, before)).toBe(true);

      await transition(versionId, 'reactivate');
      expect((await detail(versionId)).effectiveTo).toBeNull();

      // 예전 화면이 시작일을 앞날로 넣었던 버전 — 종료일 < 시작일은 DB 제약 위반(500)이다.
      await setDates(versionId, '2099-01-01', null);
      await transition(versionId, 'obsolete');
      expect((await detail(versionId)).effectiveTo).toBe('2099-01-01');
    });

    /** 수치 항목은 단위가 필수라(#1016) 글자 항목으로 확정한다 — 기간만 본다. */
    function textItem(versionId: number): Record<string, unknown> {
      return { ...item(versionId, 1, 'A'), dataTypeCode: 'TEXT' };
    }

    /** 자정(현장)을 넘겨 도는 경우 — 시작할 때의 오늘과 지금의 오늘 둘 다 받는다. */
    function today(value: string | null, before: string): boolean {
      return value === before || value === siteToday();
    }

    async function detail(versionId: number): Promise<{ effectiveFrom: string; effectiveTo: string | null }> {
      const response = await request(app.getHttpServer())
        .get(`/api/quality/inspection-plan-versions/${versionId}`)
        .set('Cookie', cookie)
        .expect(200);
      return response.body.inspectionPlanVersion;
    }

    async function setDates(versionId: number, from: string, to: string | null): Promise<void> {
      await prisma.inspection_plan_version.update({
        where: { inspection_plan_version_id: versionId },
        data: { effective_from: new Date(from), effective_to: to === null ? null : new Date(to) },
      });
    }

    async function transition(versionId: number, action: 'obsolete' | 'reactivate'): Promise<void> {
      await request(app.getHttpServer())
        .post(`/api/quality/inspection-plan-versions/${versionId}:${action}`)
        .set('Cookie', cookie)
        .set('Idempotency-Key', key())
        .expect(200);
    }
  });

  it('⭐ 작성중 버전 취소가 버전과 항목을 지우고, 다시 신규 버전을 발행할 수 있다', async () => {
    const planId = await createPlan();
    const versionId = await createVersion(planId);
    await putItems(versionId, [item(versionId, 1, 'A')]);
    await confirm(versionId);
    const draft = await request(app.getHttpServer())
      .post(`/api/quality/inspection-plan-versions/${versionId}:new-revision`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .expect(201);
    const draftId = draft.body.inspectionPlanVersionId as number;

    await request(app.getHttpServer())
      .delete(`/api/quality/inspection-plan-versions/${draftId}`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .expect(204);
    await request(app.getHttpServer())
      .get(`/api/quality/inspection-plan-versions/${draftId}`)
      .set('Cookie', cookie)
      .expect(404);
    expect(
      await prisma.inspection_item_spec.count({ where: { inspection_plan_version_id: draftId } }),
    ).toBe(0);

    const again = await request(app.getHttpServer())
      .post(`/api/quality/inspection-plan-versions/${versionId}:new-revision`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .expect(201);
    expect(again.body.planVersion).toBe(2);
  });

  it('⛔ 작성중이 아니거나 수집 채널이 연결된 버전은 취소가 400 STATE_LOCKED 다', async () => {
    const confirmedId = await createVersion(await createPlan());
    await putItems(confirmedId, [item(confirmedId, 1, 'A')]);
    await confirm(confirmedId);
    const notDraft = await request(app.getHttpServer())
      .delete(`/api/quality/inspection-plan-versions/${confirmedId}`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .expect(400);
    expect(notDraft.body.errors[0]).toMatchObject({ scope: 'screen', code: 'STATE_LOCKED' });

    const draftId = await createVersion(await createPlan());
    const saved = await putItems(draftId, [item(draftId, 1, 'CHANNEL')]);
    const plant = await prisma.plant.findFirstOrThrow();
    const equipment = await prisma.equipment.create({
      data: {
        plant_id: plant.plant_id,
        equipment_code: `${PREFIX}-DISCARD-EQ`,
        equipment_name: '취소 참조 설비',
        equipment_type_code: 'MACHINE',
        status_code: 'IN_SERVICE',
      },
    });
    await prisma.collection_channel.create({
      data: {
        equipment_id: equipment.equipment_id,
        channel_key: `${PREFIX}-DISCARD`,
        inspection_item_id: saved.body.items[0].inspectionItemSpecId,
      },
    });
    const mapped = await request(app.getHttpServer())
      .delete(`/api/quality/inspection-plan-versions/${draftId}`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .expect(400);
    expect(mapped.body.errors[0]).toMatchObject({ scope: 'screen', code: 'STATE_LOCKED' });

    await request(app.getHttpServer())
      .delete(`/api/quality/inspection-plan-versions/${draftId}`)
      .set('Cookie', noPermCookie)
      .set('Idempotency-Key', key())
      .expect(403);
    await request(app.getHttpServer())
      .delete('/api/quality/inspection-plan-versions/999999999')
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .expect(404);
  });

  it('⛔ 어휘 밖 샘플링·주기 코드는 400 이다', async () => {
    const planId = await createPlan();

    const rejected = await request(app.getHttpServer())
      .post('/api/quality/inspection-plan-versions')
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .send({ ...versionBody(planId), samplingMethodCode: '없는방식' })
      .expect(400);
    expect(rejected.body.errors[0]).toMatchObject({
      field: 'samplingMethodCode',
      code: 'INVALID',
    });
  });

  it('⛔ 권한이 없으면 쓰기가 403 이고, 없는 버전은 404 다', async () => {
    const planId = await createPlan();

    await request(app.getHttpServer())
      .post('/api/quality/inspection-plan-versions')
      .set('Cookie', noPermCookie)
      .set('Idempotency-Key', key())
      .send(versionBody(planId))
      .expect(403);

    await request(app.getHttpServer())
      .get('/api/quality/inspection-plan-versions/999999999')
      .set('Cookie', cookie)
      .expect(404);
    await request(app.getHttpServer())
      .get('/api/quality/inspection-plan-versions/999999999/items')
      .set('Cookie', cookie)
      .expect(404);
  });

  it('⭐ 원본 파일 — 작성중 버전에만 붙이고 빼며, 목록·내려받기는 공통 첨부 경로다. 신규 버전이 이어받는다', async () => {
    const XLSX = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('[Content_Types].xml')]);
    const planId = await createPlan();
    const versionId = await createVersion(planId);

    const added = await attach(versionId, XLSX, 'TCKT 기준서.xlsx').expect(201);
    const addValidate = validator('POST /quality/inspection-plan-versions/{inspectionPlanVersionId}/attachments', '201');
    expect(addValidate(added.body)).toBe(true);
    expect(addValidate.errors ?? []).toEqual([]);
    expect(added.body).toMatchObject({ targetTypeCode: 'INSPECTION_PLAN_VERSION_FILE', targetId: versionId, fileName: 'TCKT 기준서.xlsx' });
    const rejected = await attach(versionId, Buffer.from('MZ\x90\x00'), 'virus.xlsx').expect(400);
    expect(rejected.body.errors[0]).toMatchObject({ code: 'INVALID' });
    expect(await files(versionId)).toEqual(['TCKT 기준서.xlsx']);

    const download = await request(app.getHttpServer())
      .get(`/api/app/attachments/${String(added.body.attachmentId)}/content`)
      .set('Cookie', cookie)
      .buffer(true)
      .parse((stream, callback) => {
        const chunks: Buffer[] = [];
        stream.on('data', (chunk: Buffer) => chunks.push(chunk));
        stream.on('end', () => callback(null, Buffer.concat(chunks)));
      })
      .expect(200);
    expect(download.body).toEqual(XLSX);
    expect(download.headers['content-disposition']).toContain(`filename*=UTF-8''${encodeURIComponent('TCKT 기준서.xlsx')}`);

    await putItems(versionId, [item(versionId, 1, 'A')]);
    await confirm(versionId);
    const locked = await attach(versionId, XLSX, 'b.xlsx').expect(400);
    expect(locked.body.errors[0]).toMatchObject({ code: 'STATE_LOCKED' });
    await detach(versionId, 'attachments', added.body.attachmentId as number).expect(400);

    const next = await request(app.getHttpServer())
      .post(`/api/quality/inspection-plan-versions/${versionId}:new-revision`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .expect(201);
    const nextId = next.body.inspectionPlanVersionId as number;
    expect(await files(nextId)).toEqual(['TCKT 기준서.xlsx']);
    const copied = await prisma.attachment.findFirstOrThrow({
      where: { target_type_code: 'INSPECTION_PLAN_VERSION_FILE', target_id: nextId },
    });
    // 도면 경로로는 원본 파일을 뺄 수 없다.
    await detach(nextId, 'drawings', Number(copied.attachment_id)).expect(404);
    await detach(nextId, 'attachments', Number(copied.attachment_id)).expect(204);
    expect(await files(nextId)).toEqual([]);
    expect(await files(versionId)).toEqual(['TCKT 기준서.xlsx']);

    // 작성 취소는 그 버전의 원본 파일 행도 지운다.
    await attach(nextId, Buffer.from('%PDF-1.7'), '고객 기준서.pdf').expect(201);
    await request(app.getHttpServer())
      .delete(`/api/quality/inspection-plan-versions/${nextId}`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .expect(204);
    expect(await prisma.attachment.count({
      where: { target_type_code: { in: ['INSPECTION_PLAN_VERSION', 'INSPECTION_PLAN_VERSION_FILE'] }, target_id: nextId },
    })).toBe(0);
  });

  // ── 도우미 ──────────────────────────────────────────────────────────────

  function attach(versionId: number, bytes: Buffer, filename: string): request.Test {
    return request(app.getHttpServer())
      .post(`/api/quality/inspection-plan-versions/${versionId}/attachments`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .attach('file', bytes, { filename, contentType: 'application/octet-stream' });
  }

  function detach(versionId: number, kind: 'attachments' | 'drawings', attachmentId: number): request.Test {
    return request(app.getHttpServer())
      .delete(`/api/quality/inspection-plan-versions/${versionId}/${kind}/${attachmentId}`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key());
  }

  async function files(versionId: number): Promise<string[]> {
    const response = await request(app.getHttpServer())
      .get(`/api/app/attachments?targetTypeCode=INSPECTION_PLAN_VERSION_FILE&targetId=${versionId}`)
      .set('Cookie', cookie)
      .expect(200);
    return (response.body.items as { fileName: string }[]).map((row) => row.fileName);
  }

  function versionBody(inspectionPlanId: number): Record<string, unknown> {
    return {
      inspectionPlanId,
      // 계약에서 뺀 칸이다 — 옛 화면처럼 실어 보내도 서버가 무시한다(사용자 결정 2026-11-30).
      effectiveFrom: '2026-01-01',
      effectiveTo: '2026-01-31',
      samplingMethodCode: 'SAMPLE_BY_LOT',
      // 샘플 방식은 비율이 필수다(omf-all-around#103 · P-37).
      samplingRatio: 10,
      inspectionFrequencyCode: 'PRODUCTION_LOT',
    };
  }

  function item(versionId: number, sequenceNo: number, name: string): Record<string, unknown> {
    return {
      inspectionPlanVersionId: versionId,
      sequenceNo,
      inspectionItemCode: `${PREFIX}-${name}`,
      inspectionItemName: name,
      dataTypeCode: 'NUMERIC',
      uomId,
      measurementCount: 1,
      requiredFlag: true,
      automaticJudgment: true,
    };
  }

  async function createPlan(): Promise<number> {
    planCounter += 1;
    const created = await prisma.inspection_plan.create({
      data: {
        inspection_plan_code: `${PREFIX}-P${planCounter}`,
        inspection_plan_name: `검사기준${planCounter}`,
        inspection_type_code: 'IQC',
      },
    });
    return Number(created.inspection_plan_id);
  }

  async function createVersion(
    inspectionPlanId: number,
    extra: Record<string, unknown> = {},
  ): Promise<number> {
    const response = await request(app.getHttpServer())
      .post('/api/quality/inspection-plan-versions')
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .send({ ...versionBody(inspectionPlanId), ...extra })
      .expect(201);
    const validate = validator('POST /quality/inspection-plan-versions', '201');
    expect(validate(response.body)).toBe(true);
    expect(validate.errors ?? []).toEqual([]);
    return response.body.inspectionPlanVersionId;
  }

  async function confirm(versionId: number): Promise<{ body: { statusCode: string } }> {
    const response = await request(app.getHttpServer())
      .post(`/api/quality/inspection-plan-versions/${versionId}:confirm`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .expect(200);
    return { body: response.body };
  }

  async function putItems(
    versionId: number,
    items: Record<string, unknown>[],
  ): Promise<{ body: { items: Item[] } }> {
    const response = await putItemsRaw(versionId, items);
    expect(response.status).toBe(200);
    return { body: response.body as { items: Item[] } };
  }

  async function putItemsRaw(
    versionId: number,
    items: Record<string, unknown>[],
  ): Promise<{ status: number; body: { items: Item[]; errors: { code: string }[] } }> {
    const response = await request(app.getHttpServer())
      .put(`/api/quality/inspection-plan-versions/${versionId}/items`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .send({ items });
    return { status: response.status, body: response.body };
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
    planCounter = 0;
    await prisma.collection_channel.deleteMany({
      where: { channel_key: { startsWith: PREFIX } },
    });
    await prisma.equipment.deleteMany({
      where: { equipment_code: { startsWith: PREFIX } },
    });
    const plans = await prisma.inspection_plan.findMany({
      where: { inspection_plan_code: { startsWith: PREFIX } },
      select: { inspection_plan_id: true },
    });
    const versions = await prisma.inspection_plan_version.findMany({
      where: { inspection_plan_id: { in: plans.map((row) => row.inspection_plan_id) } },
      select: { inspection_plan_version_id: true },
    });
    const versionIds = versions.map((row) => row.inspection_plan_version_id);
    await prisma.attachment.deleteMany({
      where: { target_type_code: { in: ['INSPECTION_PLAN_VERSION', 'INSPECTION_PLAN_VERSION_FILE'] }, target_id: { in: versionIds } },
    });
    await prisma.inspection_item_spec.deleteMany({
      where: { inspection_plan_version_id: { in: versionIds } },
    });
    await prisma.inspection_plan_version.deleteMany({
      where: { inspection_plan_version_id: { in: versionIds } },
    });
    await prisma.inspection_plan.deleteMany({
      where: { inspection_plan_code: { startsWith: PREFIX } },
    });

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
