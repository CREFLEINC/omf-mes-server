/**
 * 검사기준 헤더.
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
import { configureApp } from '../src/app.setup';
import { hashPassword } from '../src/auth/password';
import { REVISION_STATUS } from '../src/planning/revision-status';
import { INSPECTION_PLAN_REFERRERS } from '../src/quality/inspection-plan/inspection-plan.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { basePlantId } from './support/system-process';

const LOGIN_ID = 'e2e-iplan-probe';
const NOPERM_ID = 'e2e-iplan-noperm';
const PASSWORD = '검사기준-검사-비밀번호';
const PREFIX = 'E2E_IPLAN';
const ROLE = 'E2E_IPLAN_ROLE';

function validator(operation: string): ValidateFunction {
  const contract = JSON.parse(
    readFileSync(join(__dirname, '../contracts/mdm-기준정보.json'), 'utf8'),
  ) as object;
  const [method, path] = operation.split(' ');
  const status = method === 'POST' && !path.includes(':') ? '201' : '200';
  const pointer = `/paths/${path.replace(/~/g, '~0').replace(/\//g, '~1')}/${method.toLowerCase()}/responses/${status}/content/application~1json/schema`;
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  for (const f of ['int64', 'int32', 'double', 'float', 'binary', 'password']) ajv.addFormat(f, true);
  ajv.addSchema(contract, 'https://omf-mes.invalid/contract');
  return ajv.compile({ $ref: `https://omf-mes.invalid/contract#${pointer}` });
}

const key = (): string => randomUUID();

describe('검사기준 헤더 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let cookie: string[];
  let noPermCookie: string[];
  let userId = 0;
  let itemId = 0;
  /** `create` 도우미가 거는 품목 — 품목 없는 기준은 400 이다(4e0ff033 · omf-all-around#366). `itemId` 필터 시험과 섞이지 않게 따로 둔다. */
  let hostItemId = 0;
  let processId = 0;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);

    await cleanup();
    const user = await prisma.app_user.create({
      data: { login_id: LOGIN_ID, user_name: '검사기준검사', status_code: 'EMPLOYED' },
    });
    userId = Number(user.app_user_id);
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

    const role = await prisma.role.create({ data: { role_code: ROLE, role_name: '검사기준검사용' } });
    await prisma.role_permission.create({
      data: { role_id: role.role_id, permission_code: 'W-06-02' },
    });
    await prisma.user_role.create({
      data: { app_user_id: user.app_user_id, role_id: role.role_id },
    });
    cookie = await login();

    const uom = await prisma.uom.findFirstOrThrow({ select: { uom_id: true } });
    itemId = Number(
      (
        await prisma.item.create({
          data: {
            item_code: `${PREFIX}-I`,
            item_name: '검사품목',
            item_type_code: 'FINISHED',
            base_uom_id: uom.uom_id,
            lot_controlled: true,
          },
        })
      ).item_id,
    );
    hostItemId = Number(
      (
        await prisma.item.create({
          data: { item_code: `${PREFIX}-H`, item_name: '기준 헤더 품목', item_type_code: 'FINISHED', base_uom_id: uom.uom_id, lot_controlled: true },
        })
      ).item_id,
    );
    processId = Number(
      (
        await prisma.process.create({
          data: { plant_id: await basePlantId(prisma),
            process_code: `${PREFIX}-PR`,
            process_name: '검사공정',
            process_type_code: 'ASSEMBLY',
          },
        })
      ).process_id,
    );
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
      WHERE c.contype = 'f' AND tn.nspname = 'quality' AND t.relname = 'inspection_plan'
    `);
    const actual = rows.map((row) => `${row.table}.${row.column}`).sort();
    expect(INSPECTION_PLAN_REFERRERS.map(([t, c]) => `${t}.${c}`).sort()).toEqual(actual);
  });

  it('목록·상세가 계약 스키마를 만족하고 상세가 ETag 를 준다', async () => {
    const id = await create('P1');

    const list = await request(app.getHttpServer())
      .get(`/api/quality/inspection-plans?q=${PREFIX}`)
      .set('Cookie', cookie)
      .expect(200);
    const listValidate = validator('GET /quality/inspection-plans');
    expect(listValidate(list.body)).toBe(true);
    expect(listValidate.errors ?? []).toEqual([]);

    const detail = await request(app.getHttpServer())
      .get(`/api/quality/inspection-plans/${id}`)
      .set('Cookie', cookie)
      .expect(200);
    const detailValidate = validator('GET /quality/inspection-plans/{inspectionPlanId}');
    expect(detailValidate(detail.body)).toBe(true);
    expect(detailValidate.errors ?? []).toEqual([]);
    expect(detail.headers.etag).toBe('1');
    // 승인 기능은 없앴다 — 승인자·승인 시각을 싣지 않는다.
    expect(detail.body.inspectionPlan).not.toHaveProperty('approvedBy');
    expect(detail.body.inspectionPlan).not.toHaveProperty('approvedAt');
  });

  it('⭐ RoHS — 등록에서 빠지면 Y, 수정에서 빠지면 그대로, 보내면 바뀐다 · 목록에도 싣는다(사용자 결정 2026-12-07)', async () => {
    const id = await create('ROHS');
    const rohsOf = async (): Promise<boolean> =>
      (await request(app.getHttpServer()).get(`/api/quality/inspection-plans/${id}`).set('Cookie', cookie).expect(200))
        .body.inspectionPlan.rohsFlag;
    expect(await rohsOf()).toBe(true);

    const header = { inspectionPlanCode: `${PREFIX}-ROHS`, inspectionPlanName: 'ROHS', inspectionTypeCode: 'OQC' };
    expect((await put(id, { ...header, rohsFlag: false }, 200)).body.rohsFlag).toBe(false);
    expect((await put(id, header, 200)).body.rohsFlag).toBe(false);

    const list = await request(app.getHttpServer())
      .get(`/api/quality/inspection-plans?q=${PREFIX}-ROHS`)
      .set('Cookie', cookie)
      .expect(200);
    expect(list.body.items).toEqual([expect.objectContaining({ inspectionPlanId: id, rohsFlag: false })]);

    const off = await request(app.getHttpServer())
      .post('/api/quality/inspection-plans')
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .send({ inspectionPlanCode: `${PREFIX}-ROHS-N`, inspectionPlanName: 'N', inspectionTypeCode: 'OQC', itemId: hostItemId, rohsFlag: false })
      .expect(201);
    expect(off.body.rohsFlag).toBe(false);
  });

  it('⭐ 복사 — RoHS 는 본문 값(빠지면 Y), 검사 방법 글은 원본 버전에서 옮긴다(사용자 결정 2026-12-07)', async () => {
    const sourceId = await create('COPY-SRC');
    await put(sourceId, { inspectionPlanCode: `${PREFIX}-COPY-SRC`, inspectionPlanName: 'COPY-SRC', inspectionTypeCode: 'OQC', rohsFlag: false }, 200);
    await addVersion(sourceId, REVISION_STATUS.CONFIRMED);
    const source = await prisma.inspection_plan_version.findFirstOrThrow({ where: { inspection_plan_id: sourceId } });
    await prisma.inspection_plan_version.update({
      where: { inspection_plan_version_id: source.inspection_plan_version_id },
      data: { inspection_method_text: 'Kiểm tra bằng mắt' },
    });

    const copied = await request(app.getHttpServer())
      .post(`/api/quality/inspection-plans/${sourceId}:copy`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .send({
        inspectionPlanCode: `${PREFIX}-COPY-DST`,
        inspectionPlanName: 'COPY-DST',
        inspectionTypeCode: 'OQC',
        itemId: hostItemId,
        sourceVersionId: Number(source.inspection_plan_version_id),
      })
      .expect(201);
    const plan = await request(app.getHttpServer())
      .get(`/api/quality/inspection-plans/${copied.body.inspectionPlanId}`)
      .set('Cookie', cookie)
      .expect(200);
    expect(plan.body.inspectionPlan.rohsFlag).toBe(true);
    const version = await request(app.getHttpServer())
      .get(`/api/quality/inspection-plan-versions/${copied.body.inspectionPlanVersionId}`)
      .set('Cookie', cookie)
      .expect(200);
    expect(version.body.inspectionPlanVersion.inspectionMethodText).toBe('Kiểm tra bằng mắt');
  });

  it('⭐ 버전이 붙으면 코드가 잠긴다', async () => {
    const id = await create('P2');
    await addVersion(id, REVISION_STATUS.DRAFT);

    const detail = await request(app.getHttpServer())
      .get(`/api/quality/inspection-plans/${id}`)
      .set('Cookie', cookie)
      .expect(200);
    expect(detail.body.editability).toMatchObject({ reason: 'REFERENCED', referenceCount: 1 });
  });

  it('⭐ 목록이 기준마다 가장 최근 판의 상태를 싣는다 — 판이 없으면 null(사용자 결정 2026-12-26)', async () => {
    const id = await create('LATEST');
    const latest = async () => {
      const { body } = await request(app.getHttpServer())
        .get(`/api/quality/inspection-plans?q=${PREFIX}-LATEST`).set('Cookie', cookie).expect(200);
      expect(validator('GET /quality/inspection-plans')(body)).toBe(true);
      return body.items.find((row: { inspectionPlanId: number }) => row.inspectionPlanId === id).latestVersionStatusCode;
    };
    expect(await latest()).toBeNull();
    // 큰 판을 먼저 넣는다 — 넣은 순서가 아니라 판 번호로 고른다.
    await addVersion(id, REVISION_STATUS.DRAFT, 2);
    await addVersion(id, REVISION_STATUS.CONFIRMED);
    expect(await latest()).toBe(REVISION_STATUS.DRAFT);
  });

  it('⛔ 어휘 밖 검사유형·없는 대상·중복 코드는 400 이다', async () => {
    const badType = await request(app.getHttpServer())
      .post('/api/quality/inspection-plans')
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .send({
        inspectionPlanCode: `${PREFIX}-BAD`,
        inspectionPlanName: '어휘 밖',
        // ⚠ 설비 점검의 값(DAILY)을 넣어 본다 — 같은 이름 다른 그룹이다.
        inspectionTypeCode: 'DAILY',
      })
      .expect(400);
    expect(badType.body.errors[0]).toMatchObject({
      field: 'inspectionTypeCode',
      code: 'INVALID',
    });

    const badItem = await request(app.getHttpServer())
      .post('/api/quality/inspection-plans')
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .send({
        inspectionPlanCode: `${PREFIX}-BADI`,
        inspectionPlanName: '없는 품목',
        inspectionTypeCode: 'IQC',
        itemId: 999999999,
      })
      .expect(400);
    expect(badItem.body.errors[0]).toMatchObject({ field: 'itemId', code: 'INVALID' });

    // 「전 품목 공통」 기준(품목 없음)은 없앴다 — 품목 없이 만들면 400 REQUIRED itemId(4e0ff033 · omf-all-around#366).
    const noItem = await request(app.getHttpServer())
      .post('/api/quality/inspection-plans')
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .send({ inspectionPlanCode: `${PREFIX}-NOI`, inspectionPlanName: '품목 없음', inspectionTypeCode: 'OQC' })
      .expect(400);
    expect(noItem.body.errors).toEqual([expect.objectContaining({ field: 'itemId', code: 'REQUIRED' })]);

    await create('DUP');
    const duplicated = await request(app.getHttpServer())
      .post('/api/quality/inspection-plans')
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .send({
        inspectionPlanCode: `${PREFIX}-DUP`,
        inspectionPlanName: '중복',
        inspectionTypeCode: 'OQC',
        itemId: hostItemId,
      })
      .expect(400);
    expect(duplicated.body.errors[0]).toMatchObject({
      field: 'inspectionPlanCode',
      code: 'UNIQUE_VIOLATION',
    });
  });

  it('⭐ 적용 대상 셋과 검사유형 필터가 오간다', async () => {
    const id = await create('P7');

    const saved = await request(app.getHttpServer())
      .put(`/api/quality/inspection-plans/${id}`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .set('If-Match', '1')
      .send({
        inspectionPlanCode: `${PREFIX}-P7`,
        inspectionPlanName: '고친 이름',
        inspectionTypeCode: 'PQC',
        itemId,
        processId,
        nameKo: '한국어',
        nameVi: 'Tieng Viet',
        pqcSkipAllowed: true,
      })
      .expect(200);
    // PQC 기준은 공정에 붙지 않는다 — 보낸 공정은 비워 저장한다(사용자 결정 2026-11-04).
    expect(saved.body).toMatchObject({
      itemId,
      processId: null,
      inspectionTypeCode: 'PQC',
      pqcSkipAllowed: true,
      nameKo: '한국어',
    });

    const filtered = await request(app.getHttpServer())
      .get(`/api/quality/inspection-plans?q=${PREFIX}&inspectionTypeCode=PQC`)
      .set('Cookie', cookie)
      .expect(200);
    expect(
      filtered.body.items.map((p: { inspectionPlanId: number }) => p.inspectionPlanId),
    ).toEqual([id]);

    const byItem = await request(app.getHttpServer())
      .get(`/api/quality/inspection-plans?itemId=${itemId}`)
      .set('Cookie', cookie)
      .expect(200);
    expect(byItem.body.items).toHaveLength(1);
  });

  describe('공장으로 거른다 — 기준의 공장은 품목의 공장(BOM)이다(클라이언트 요청 2026-11-27)', () => {
    const Q = `${PREFIX}-PL-`;
    let plantA = 0;
    let plantB = 0;

    beforeAll(async () => {
      const base = await prisma.plant.findFirstOrThrow({ orderBy: { plant_id: 'asc' } });
      const uom = await prisma.uom.findFirstOrThrow({ select: { uom_id: true } });
      const plant = async (suffix: string): Promise<number> =>
        Number(
          (
            await prisma.plant.create({
              data: {
                plant_code: `${PREFIX}_${suffix}`,
                plant_name: `${PREFIX} ${suffix}`,
                legal_entity_id: base.legal_entity_id,
                timezone_code: 'Asia/Ho_Chi_Minh',
              },
            })
          ).plant_id,
        );
      plantA = await plant('A');
      plantB = await plant('B');
      const item: Record<string, bigint> = {};
      for (const name of ['PA', 'PB', 'BOTH', 'NONE']) {
        item[name] = (
          await prisma.item.create({
            data: { item_code: `${Q}${name}`, item_name: name, item_type_code: 'FINISHED', base_uom_id: uom.uom_id },
          })
        ).item_id;
      }
      // BOTH 는 두 공장 BOM 의 구성품이다.
      for (const [parent, plantId] of [['PA', plantA], ['PB', plantB]] as const) {
        await prisma.bom.create({
          data: {
            parent_item_id: item[parent],
            bom_code: `${Q}BOM`,
            bom_version: 1,
            status_code: 'CONFIRMED',
            effective_from: new Date('2026-01-01'),
            base_qty: 1,
            base_uom_id: uom.uom_id,
            plant_id: plantId,
            bom_component: {
              create: [{ component_item_id: item.BOTH, required_qty: 1, uom_id: uom.uom_id, sequence_no: 1 }],
            },
          },
        });
      }
      for (const name of ['PA', 'PB', 'BOTH', 'NONE', 'COMMON']) {
        await prisma.inspection_plan.create({
          data: {
            inspection_plan_code: `${Q}${name}`,
            inspection_plan_name: name,
            inspection_type_code: name === 'PA' ? 'IQC' : 'OQC',
            item_id: name === 'COMMON' ? null : item[name],
          },
        });
      }
    });

    const listed = async (query: string): Promise<string[]> =>
      (
        await request(app.getHttpServer())
          .get(`/api/quality/inspection-plans?q=${Q}&size=50&${query}`)
          .set('Cookie', cookie)
          .expect(200)
      ).body.items
        .map((p: { inspectionPlanCode: string }) => p.inspectionPlanCode.slice(Q.length))
        .sort();

    it('⭐ plantId 는 품목이 모품목·구성품으로 든 BOM 의 공장으로 거른다 — 두 공장 BOM 에 든 품목의 기준은 두 공장에서 나온다', async () => {
      expect(await listed(`plantId=${plantA}`)).toEqual(['BOTH', 'NONE', 'PA']);
      expect(await listed(`plantId=${plantB}`)).toEqual(['BOTH', 'NONE', 'PB']);
    });

    // 품목이 빈 옛 「전 품목 공통」 기준(COMMON · DB 로 넣은 남은 행)은 목록에 나오지 않는다(4e0ff033 · omf-all-around#366).
    it('⭐ 공장을 모르는 품목의 기준은 어느 plantId 로도 나오고, 품목이 빈 옛 기준은 나오지 않는다', async () => {
      expect(await listed('plantId=999999999')).toEqual(['NONE']);
      expect(await listed('')).toEqual(['BOTH', 'NONE', 'PA', 'PB']);
    });

    it('⭐ PL13 plantId 검사기준도 레진 품목 기준을 내지 않는다', async () => {
      const plantId = async (code: string): Promise<number> => {
        const existing = await prisma.plant.findFirst({ where: { plant_code: code } });
        if (existing) return Number(existing.plant_id);
        const base = await prisma.plant.findFirstOrThrow({ orderBy: { plant_id: 'asc' } });
        return Number(
          (
            await prisma.plant.create({
              data: {
                plant_code: code,
                plant_name: code,
                legal_entity_id: base.legal_entity_id,
                timezone_code: 'Asia/Ho_Chi_Minh',
              },
            })
          ).plant_id,
        );
      };
      const uom = await prisma.uom.findFirstOrThrow({ select: { uom_id: true } });
      const resin = await prisma.item.create({
        data: {
          item_code: `${PREFIX}-RESIN`,
          item_name: `RESIN ${PREFIX}`,
          item_type_code: 'RAW_MATERIAL',
          base_uom_id: uom.uom_id,
        },
      });
      await prisma.inspection_plan.create({
        data: {
          inspection_plan_code: `${PREFIX}-RESIN`,
          inspection_plan_name: 'RESIN',
          inspection_type_code: 'IQC',
          item_id: resin.item_id,
        },
      });
      const listedAt = async (id: number): Promise<string[]> =>
        (
          await request(app.getHttpServer())
            .get(`/api/quality/inspection-plans?q=${PREFIX}-RESIN&plantId=${id}`)
            .set('Cookie', cookie)
            .expect(200)
        ).body.items.map((p: { inspectionPlanCode: string }) => p.inspectionPlanCode);

      expect(await listedAt(await plantId('PL11'))).toEqual([`${PREFIX}-RESIN`]);
      expect(await listedAt(await plantId('PL13'))).toEqual([]);
    });

    it('⭐ q·inspectionTypeCode 와 함께 쓰고 page.total 도 걸러진 건수다', async () => {
      expect(await listed(`plantId=${plantA}&inspectionTypeCode=IQC`)).toEqual(['PA']);
      expect(await listed(`plantId=${plantB}&inspectionTypeCode=IQC`)).toEqual([]);
      const paged = await request(app.getHttpServer())
        .get(`/api/quality/inspection-plans?q=${Q}&plantId=${plantA}&size=2`)
        .set('Cookie', cookie)
        .expect(200);
      expect(paged.body.items).toHaveLength(2);
      expect(paged.body.page.total).toBe(3); // COMMON 은 빠진다(omf-all-around#366)
    });
  });

  it('사용 중지·다시 사용이 목록 기본값을 가른다', async () => {
    const id = await create('P8');

    await request(app.getHttpServer())
      .post(`/api/quality/inspection-plans/${id}:deactivate`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .set('If-Match', '1')
      .expect(200);

    const defaults = await request(app.getHttpServer())
      .get(`/api/quality/inspection-plans?q=${PREFIX}-P8`)
      .set('Cookie', cookie)
      .expect(200);
    expect(defaults.body.items).toHaveLength(0);

    await request(app.getHttpServer())
      .post(`/api/quality/inspection-plans/${id}:activate`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .set('If-Match', '2')
      .expect(200);
  });

  it('⛔ 권한이 없으면 쓰기가 403 이고, 없는 검사기준은 404 다', async () => {
    await request(app.getHttpServer())
      .post('/api/quality/inspection-plans')
      .set('Cookie', noPermCookie)
      .set('Idempotency-Key', key())
      .send({
        inspectionPlanCode: `${PREFIX}-X`,
        inspectionPlanName: '막힘',
        inspectionTypeCode: 'IQC',
        itemId,
      })
      .expect(403);

    await request(app.getHttpServer())
      .get('/api/quality/inspection-plans/999999999')
      .set('Cookie', cookie)
      .expect(404);
  });

  it('⭐⭐ 기준 수정이 검사 수준을 함께 저장하고, 본 수준 판이 다르면 기본 정보까지 되돌린다(omf-all-around#357)', async () => {
    const create = await request(app.getHttpServer())
      .post('/api/quality/inspection-plans')
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .send({ inspectionPlanCode: `${PREFIX}-L1`, inspectionPlanName: 'L1', inspectionTypeCode: 'IQC', itemId })
      .expect(201);
    const id = Number(create.body.inspectionPlanId);
    const body = (name: string) => ({ inspectionPlanCode: `${PREFIX}-L1`, inspectionPlanName: name, inspectionTypeCode: 'IQC', itemId });

    await put(id, { ...body('L1-a'), inspectionLevelCode: 'NORMAL', inspectionLevelReason: ' 첫 지정 ', inspectionLevelVersionNo: null }, 200);
    const level = await prisma.item_inspection_level.findUniqueOrThrow({ where: { item_id: itemId } });
    expect(level.inspection_level_code).toBe('NORMAL');
    const histories = await prisma.item_inspection_level_history.findMany({ where: { item_id: itemId } });
    expect(histories).toEqual([
      expect.objectContaining({ from_level_code: null, to_level_code: 'NORMAL', change_type_code: 'MANUAL', reason: '첫 지정', changed_by: BigInt(userId) }),
    ]);

    // 창을 연 뒤 다른 저장이 수준을 바꿨다 — 기준명도 저장되지 않는다(한 트랜잭션).
    const conflict = await put(id, { ...body('L1-b'), inspectionLevelCode: 'TIGHTENED', inspectionLevelVersionNo: level.version_no + 1 }, 409);
    expect(conflict.body).toMatchObject({ conflictCause: 'user' });
    const after = await prisma.inspection_plan.findUniqueOrThrow({ where: { inspection_plan_id: id } });
    expect(after.inspection_plan_name).toBe('L1-a');
    expect((await prisma.item_inspection_level.findUniqueOrThrow({ where: { item_id: itemId } })).inspection_level_code).toBe('NORMAL');
    expect(await prisma.item_inspection_level_history.count({ where: { item_id: itemId } })).toBe(1);
  });

  it('⛔ IQC 가 아닌 기준에 수준을 실으면 400 inspectionLevelCode, IQC 대상이 아닌 품목의 수준 지정은 400 itemId(omf-all-around#357)', async () => {
    const id = await create('L2');
    const rejected = await put(id, { inspectionPlanCode: `${PREFIX}-L2`, inspectionPlanName: 'L2-x', inspectionTypeCode: 'OQC', inspectionLevelCode: 'NORMAL' }, 400);
    expect(rejected.body.errors).toEqual([expect.objectContaining({ field: 'inspectionLevelCode', code: 'INVALID' })]);
    expect((await prisma.inspection_plan.findUniqueOrThrow({ where: { inspection_plan_id: id } })).inspection_plan_name).toBe('L2');

    const uom = await prisma.uom.findFirstOrThrow({ select: { uom_id: true } });
    const outsider = await prisma.item.create({
      data: { item_code: `${PREFIX}-J`, item_name: 'IQC 밖 품목', item_type_code: 'FINISHED', base_uom_id: uom.uom_id, lot_controlled: true },
    });
    const level = await request(app.getHttpServer())
      .post('/api/quality/item-inspection-levels')
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .send({ itemId: Number(outsider.item_id), inspectionLevelCode: 'NORMAL' })
      .expect(400);
    expect(level.body.errors).toEqual([expect.objectContaining({ field: 'itemId', code: 'INVALID' })]);

    // 검사 수준 쓰기는 검사 기준 관리(W-06-02) 권한이다 — 없으면 403.
    await request(app.getHttpServer())
      .post('/api/quality/item-inspection-levels')
      .set('Cookie', noPermCookie)
      .set('Idempotency-Key', key())
      .send({ itemId, inspectionLevelCode: 'NORMAL' })
      .expect(403);
  });

  describe('불량코드 목록 — 버전이 아니라 기준에 붙는다(사용자 결정 2026-12-09)', () => {
    let major = 0;
    let gas = 0;
    let burr = 0;
    let retired = 0;
    let carton = 0;

    beforeAll(async () => {
      const parent = await prisma.defect_code.create({
        data: { defect_code: `${PREFIX}-INJ`, defect_name: '사출', name_ko: '사출' },
      });
      major = Number(parent.defect_code_id);
      const packing = await prisma.defect_code.create({ data: { defect_code: `${PREFIX}-PKG`, defect_name: '포장재' } });
      const detail = async (code: string, name: string, parentId = parent.defect_code_id, isActive = true): Promise<number> =>
        Number(
          (
            await prisma.defect_code.create({
              data: { defect_code: `${PREFIX}-${code}`, defect_name: name, parent_defect_code_id: parentId, is_active: isActive },
            })
          ).defect_code_id,
        );
      // 만든 순서(id)와 코드 순서를 어긋나게 둔다 — 정렬이 빠지면 id 순으로 나와 드러난다.
      burr = await detail('INJ-02', '버');
      gas = await detail('INJ-01', '가스');
      retired = await detail('INJ-03', '옛 불량', parent.defect_code_id, false);
      // 상세 코드만 보면 맨 앞이지만 대분류(PKG)가 뒤라 맨 뒤에 온다.
      carton = await detail('A-CARTON', '찢어짐', packing.defect_code_id);
    });

    const detailOf = (id: number): Promise<request.Response> =>
      request(app.getHttpServer()).get(`/api/quality/inspection-plans/${id}`).set('Cookie', cookie).expect(200);
    const idsOf = async (id: number): Promise<number[]> =>
      (await detailOf(id)).body.defectCodes.map((code: { defectCodeId: number }) => code.defectCodeId);
    const planBody = (suffix: string): object => ({
      inspectionPlanCode: `${PREFIX}-${suffix}`,
      inspectionPlanName: suffix,
      inspectionTypeCode: 'OQC',
      itemId: hostItemId,
    });
    const createWith = async (suffix: string, defectCodeIds?: number[]): Promise<number> =>
      (
        await request(app.getHttpServer())
          .post('/api/quality/inspection-plans')
          .set('Cookie', cookie)
          .set('Idempotency-Key', key())
          .send({ ...planBody(suffix), ...(defectCodeIds === undefined ? {} : { defectCodeIds }) })
          .expect(201)
      ).body.inspectionPlanId;

    it('⭐ 등록에 실은 불량코드 목록이 기준 상세와 버전 상세에 대분류 이름과 함께 실린다', async () => {
      // 보낸 순서가 아니라 대분류 코드 · 상세 코드 순으로 내린다.
      const id = await createWith('DC1', [carton, burr, gas]);

      const detail = await detailOf(id);
      const validate = validator('GET /quality/inspection-plans/{inspectionPlanId}');
      expect(validate(detail.body)).toBe(true);
      expect(validate.errors ?? []).toEqual([]);
      const parent = { parentDefectCodeId: major, parentDefectCode: `${PREFIX}-INJ`, parentDefectName: '사출', parentNameKo: '사출' };
      const expected = [
        { defectCodeId: gas, defectCode: `${PREFIX}-INJ-01`, defectName: '가스', ...parent, isActive: true },
        { defectCodeId: burr, defectCode: `${PREFIX}-INJ-02`, defectName: '버', ...parent, isActive: true },
        {
          defectCodeId: carton,
          defectCode: `${PREFIX}-A-CARTON`,
          defectName: '찢어짐',
          parentDefectCodeId: expect.any(Number),
          parentDefectCode: `${PREFIX}-PKG`,
          parentDefectName: '포장재',
          isActive: true,
        },
      ];
      expect(detail.body.defectCodes).toEqual(expected);
      // 자기 목록은 「쓰이고 있다」가 아니다 — 코드 잠금은 버전이 붙었을 때만이다.
      expect(detail.body.editability).toMatchObject({ reason: 'EDITABLE', referenceCount: 0 });

      await addVersion(id, REVISION_STATUS.CONFIRMED);
      const version = await prisma.inspection_plan_version.findFirstOrThrow({ where: { inspection_plan_id: id } });
      const versionDetail = await request(app.getHttpServer())
        .get(`/api/quality/inspection-plan-versions/${version.inspection_plan_version_id}`)
        .set('Cookie', cookie)
        .expect(200);
      const validateVersion = validator('GET /quality/inspection-plan-versions/{inspectionPlanVersionId}');
      expect(validateVersion(versionDetail.body)).toBe(true);
      expect(validateVersion.errors ?? []).toEqual([]);
      expect(versionDetail.body.defectCodes).toEqual(expected);
    });

    it('⭐ 수정 — 빠지면 그대로, 빈 배열이면 지우고, 보내면 통째로 바꾼다', async () => {
      const id = await createWith('DC2', [gas]);

      await put(id, planBody('DC2'), 200);
      expect(await idsOf(id)).toEqual([gas]);

      await put(id, { ...planBody('DC2'), defectCodeIds: [burr] }, 200);
      expect(await idsOf(id)).toEqual([burr]);

      await put(id, { ...planBody('DC2'), defectCodeIds: [] }, 200);
      expect(await idsOf(id)).toEqual([]);
    });

    it('⭐ 확정된 버전이 있는 기준도 새 버전 없이 목록을 바꾼다', async () => {
      const id = await createWith('DC3');
      await addVersion(id, REVISION_STATUS.CONFIRMED);

      await put(id, { ...planBody('DC3'), defectCodeIds: [gas] }, 200);

      const versions = await prisma.inspection_plan_version.findMany({ where: { inspection_plan_id: id } });
      expect(versions.map((row) => [row.plan_version, row.status_code])).toEqual([[1, REVISION_STATUS.CONFIRMED]]);
      const versionDetail = await request(app.getHttpServer())
        .get(`/api/quality/inspection-plan-versions/${versions[0].inspection_plan_version_id}`)
        .set('Cookie', cookie)
        .expect(200);
      expect(versionDetail.body.defectCodes.map((code: { defectCodeId: number }) => code.defectCodeId)).toEqual([gas]);
    });

    it('⭐ 복사 — 본문에 없으면 원본 기준의 목록을 옮기고, 보내면 그 값이다', async () => {
      const sourceId = await createWith('DC4', [gas, burr]);
      await addVersion(sourceId, REVISION_STATUS.CONFIRMED);
      const source = await prisma.inspection_plan_version.findFirstOrThrow({ where: { inspection_plan_id: sourceId } });
      const copy = async (suffix: string, extra: object): Promise<number> =>
        (
          await request(app.getHttpServer())
            .post(`/api/quality/inspection-plans/${sourceId}:copy`)
            .set('Cookie', cookie)
            .set('Idempotency-Key', key())
            .send({ ...planBody(suffix), sourceVersionId: Number(source.inspection_plan_version_id), ...extra })
            .expect(201)
        ).body.inspectionPlanId;

      expect(await idsOf(await copy('DC4-A', {}))).toEqual([gas, burr]);
      expect(await idsOf(await copy('DC4-B', { defectCodeIds: [burr] }))).toEqual([burr]);
      expect(await idsOf(await copy('DC4-C', { defectCodeIds: [] }))).toEqual([]);
    });

    it('⛔ 없는 코드·대분류·같은 코드 두 번은 400 이고 기준이 바뀌지 않는다', async () => {
      const id = await createWith('DC5', [gas]);

      const rejected = await put(id, { ...planBody('DC5'), inspectionPlanName: '바뀐 이름', defectCodeIds: [burr, major, 999999999, burr] }, 400);
      expect(rejected.body.errors.map((error: { field: string; code: string }) => [error.field, error.code])).toEqual([
        ['defectCodeIds[1]', 'INVALID'],
        ['defectCodeIds[2]', 'INVALID'],
        ['defectCodeIds[3]', 'INVALID'],
      ]);

      const after = await detailOf(id);
      expect(after.body.inspectionPlan.inspectionPlanName).toBe('DC5');
      expect(after.body.defectCodes.map((code: { defectCodeId: number }) => code.defectCodeId)).toEqual([gas]);
    });

    it('사용 중지된 코드는 목록에 남고 isActive=false 로 실린다', async () => {
      const id = await createWith('DC6', [gas, retired]);

      const detail = await detailOf(id);
      expect(detail.body.defectCodes.map((code: { defectCodeId: number; isActive: boolean }) => [code.defectCodeId, code.isActive])).toEqual([
        [gas, true],
        [retired, false],
      ]);
    });
  });

  // ── 도우미 ──────────────────────────────────────────────────────────────

  /** 기준 수정 — 상세의 ETag 로 잠근다. */
  async function put(id: number, body: object, status: number): Promise<request.Response> {
    const detail = await request(app.getHttpServer())
      .get(`/api/quality/inspection-plans/${id}`)
      .set('Cookie', cookie)
      .expect(200);
    return request(app.getHttpServer())
      .put(`/api/quality/inspection-plans/${id}`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .set('If-Match', String(detail.headers.etag))
      .send(body)
      .expect(status);
  }

  async function create(suffix: string): Promise<number> {
    const response = await request(app.getHttpServer())
      .post('/api/quality/inspection-plans')
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      // OQC 라 품목 「IQC 대상」 연동이 없다. 품목은 필수다(4e0ff033 · omf-all-around#366). 이 도우미는 헤더 CRUD 만 본다.
      .send({
        inspectionPlanCode: `${PREFIX}-${suffix}`,
        inspectionPlanName: suffix,
        inspectionTypeCode: 'OQC',
        itemId: hostItemId,
      })
      .expect(201);
    const validate = validator('POST /quality/inspection-plans');
    expect(validate(response.body)).toBe(true);
    expect(validate.errors ?? []).toEqual([]);
    return response.body.inspectionPlanId;
  }

  /** 버전 API 는 다음 PR 이다 — 참조와 확정 상태를 세우려면 DB 로 넣는다. */
  async function addVersion(inspectionPlanId: number, statusCode: string, planVersion = 1): Promise<void> {
    await prisma.inspection_plan_version.create({
      data: {
        inspection_plan_id: inspectionPlanId,
        plan_version: planVersion,
        effective_from: new Date('2026-01-01'),
        sampling_method_code: 'FULL_INSPECTION',
        inspection_frequency_code: 'PRODUCTION_LOT',
        status_code: statusCode,
      },
    });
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
    const plans = await prisma.inspection_plan.findMany({
      where: { inspection_plan_code: { startsWith: PREFIX } },
      select: { inspection_plan_id: true },
    });
    await prisma.inspection_plan_version.deleteMany({
      where: { inspection_plan_id: { in: plans.map((row) => row.inspection_plan_id) } },
    });
    await prisma.inspection_plan.deleteMany({
      where: { inspection_plan_code: { startsWith: PREFIX } },
    });
    // 목록 행은 기준을 지울 때 함께 지워진다(CASCADE). 상세를 먼저 지워야 대분류가 지워진다.
    await prisma.defect_code.deleteMany({ where: { defect_code: { startsWith: PREFIX }, parent_defect_code_id: { not: null } } });
    await prisma.defect_code.deleteMany({ where: { defect_code: { startsWith: PREFIX } } });
    const items = { item: { item_code: { startsWith: PREFIX } } };
    await prisma.item_inspection_level_history.deleteMany({ where: items });
    await prisma.item_inspection_level.deleteMany({ where: items });
    const boms = { item: { item_code: { startsWith: PREFIX } } };
    await prisma.bom_component.deleteMany({ where: { bom: boms } });
    await prisma.bom.deleteMany({ where: boms });
    await prisma.item.deleteMany({ where: { item_code: { startsWith: PREFIX } } });
    await prisma.plant.deleteMany({ where: { plant_code: { startsWith: PREFIX } } });
    // 공정이 생기면 「전 공정」 단말에 자동으로 붙는다 — 그 행을 먼저 지워야 공정을 지울 수 있다.
    await prisma.terminal_process.deleteMany({ where: { process: { process_code: { startsWith: PREFIX } } } });
    await prisma.process.deleteMany({ where: { process_code: { startsWith: PREFIX } } });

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
