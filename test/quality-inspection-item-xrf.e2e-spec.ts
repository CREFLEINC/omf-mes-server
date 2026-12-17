/**
 * 검사 기준 항목의 XRF 자료형 — 부위 하나가 항목 하나이고, 원소와 한도는 재질에서 정해진다(사용자 결정 2026-12-17).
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
import { PrismaService } from '../src/prisma/prisma.service';

const LOGIN_ID = 'e2e-ixrf-probe';
const PASSWORD = 'XRF-항목-검사-비밀번호';
const PREFIX = 'E2E_IXRF';
const ROLE = 'E2E_IXRF_ROLE';

function validator(operation: string): ValidateFunction {
  const contract = JSON.parse(readFileSync(join(__dirname, '../contracts/mdm-기준정보.json'), 'utf8')) as object;
  const [method, path] = operation.split(' ');
  const pointer = `/paths/${path.replace(/~/g, '~0').replace(/\//g, '~1')}/${method.toLowerCase()}/responses/200/content/application~1json/schema`;
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  for (const f of ['int64', 'int32', 'double', 'float', 'binary', 'password']) ajv.addFormat(f, true);
  ajv.addSchema(contract, 'https://omf-mes.invalid/contract');
  return ajv.compile({ $ref: `https://omf-mes.invalid/contract#${pointer}` });
}

interface ItemBody {
  inspectionItemSpecId: number;
  dataTypeCode: string;
  xrfMaterialId: number | null;
  xrfMaterialCode: string | null;
  xrfMaterialName: string | null;
  xrfLimits: { elementCode: string; upperLimitPpm: number }[] | null;
}

describe('검사 기준 항목 XRF 자료형 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let cookie: string[];
  let planCounter = 0;
  let resinPe = 0;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);

    await cleanup();
    const user = await prisma.app_user.create({ data: { login_id: LOGIN_ID, user_name: 'XRF 항목', status_code: 'EMPLOYED' } });
    await prisma.user_credential.create({ data: { app_user_id: user.app_user_id, password_hash: await hashPassword(PASSWORD) } });
    const role = await prisma.role.create({ data: { role_code: ROLE, role_name: 'XRF 항목 검사용' } });
    await prisma.role_permission.create({ data: { role_id: role.role_id, permission_code: 'W-06-02' } });
    await prisma.user_role.create({ data: { app_user_id: user.app_user_id, role_id: role.role_id } });
    cookie = await login();
    resinPe = Number((await prisma.xrf_material.findUniqueOrThrow({ where: { material_code: 'RESIN-PE' } })).xrf_material_id);
  });

  afterAll(async () => {
    await cleanup();
    await app.close();
  });

  it('⭐ XRF 항목은 재질 코드 · 이름 · 원소 순서의 지금 한도를 싣고, 다른 항목은 넷 다 null 이다', async () => {
    const versionId = await draftVersion();
    const saved = await putItems(versionId, [xrf(versionId, 1, resinPe), text(versionId, 2)]);
    expect(saved.status).toBe(200);

    const listed = await request(app.getHttpServer())
      .get(`/api/quality/inspection-plan-versions/${versionId}/items`)
      .set('Cookie', cookie)
      .expect(200);
    const validate = validator('GET /quality/inspection-plan-versions/{inspectionPlanVersionId}/items');
    expect(validate(listed.body)).toBe(true);
    expect(validate.errors ?? []).toEqual([]);
    const [part, other] = listed.body.items as ItemBody[];
    expect(part).toMatchObject({ dataTypeCode: 'XRF', xrfMaterialId: resinPe, xrfMaterialCode: 'RESIN-PE', xrfMaterialName: '수지 · PE' });
    expect(part.xrfLimits?.map((l) => `${l.elementCode}${l.upperLimitPpm}`)).toEqual([
      'Cr700', 'Cl900', 'S10000', 'Br900', 'Cd70', 'Hg700', 'Pb700', 'Sn900', 'Sb1000',
    ]);
    expect(other).toMatchObject({ xrfMaterialId: null, xrfMaterialCode: null, xrfMaterialName: null, xrfLimits: null });
    expect(saved.body.items).toEqual(listed.body.items);
  });

  it('⛔ XRF 는 재질이 필수이고, 단위 · 한계 · 허용 불량 수를 비우며 한 번 잰다 — 다른 자료형은 재질을 고르지 않는다', async () => {
    const versionId = await draftVersion();
    const noMaterial = await putItems(versionId, [xrf(versionId, 1, null)]);
    expect(noMaterial.status).toBe(400);
    expect(fields(noMaterial.body)).toEqual([['items[0].xrfMaterialId', 'REQUIRED']]);

    const uomId = Number((await prisma.uom.findFirstOrThrow({ select: { uom_id: true } })).uom_id);
    const shaped = await putItems(versionId, [
      { ...xrf(versionId, 1, resinPe), uomId, upperLimit: 100, acceptanceNumber: 0, measurementCount: 3 },
    ]);
    expect(shaped.status).toBe(400);
    expect(fields(shaped.body)).toEqual([
      ['items[0].uomId', 'INVALID'],
      ['items[0].upperLimit', 'INVALID'],
      ['items[0].acceptanceNumber', 'INVALID'],
      ['items[0].measurementCount', 'INVALID'],
    ]);

    const textWithMaterial = await putItems(versionId, [{ ...text(versionId, 1), xrfMaterialId: resinPe }]);
    expect(textWithMaterial.status).toBe(400);
    expect(fields(textWithMaterial.body)).toEqual([['items[0].xrfMaterialId', 'INVALID']]);
  });

  it('⭐⭐ 사용 안 함 재질은 새로 고를 수 없지만, 이미 그 재질로 저장된 항목은 다시 저장된다', async () => {
    const material = await prisma.xrf_material.create({
      data: { material_code: `${PREFIX}-OFF`, material_name: '곧 끌 재질', xrf_material_limit: { create: [{ element_code: 'Pb', upper_limit_ppm: 100 }] } },
    });
    const materialId = Number(material.xrf_material_id);
    const versionId = await draftVersion();
    const first = await putItems(versionId, [xrf(versionId, 1, materialId)]);
    expect(first.status).toBe(200);
    await prisma.xrf_material.update({ where: { xrf_material_id: material.xrf_material_id }, data: { is_active: false } });

    const kept = first.body.items[0];
    const again = await putItems(versionId, [{ ...xrf(versionId, 1, materialId), inspectionItemSpecId: kept.inspectionItemSpecId }]);
    expect(again.status).toBe(200);

    const added = await putItems(versionId, [
      { ...xrf(versionId, 1, materialId), inspectionItemSpecId: kept.inspectionItemSpecId },
      xrf(versionId, 2, materialId),
    ]);
    expect(added.status).toBe(400);
    expect(fields(added.body)).toEqual([['items[1].xrfMaterialId', 'INVALID']]);
  });

  it('⭐ XRF 항목을 다른 자료형으로 바꾸면 재질이 지워지고, 신규 버전 발행은 재질을 잇는다', async () => {
    const versionId = await draftVersion();
    const saved = await putItems(versionId, [xrf(versionId, 1, resinPe), xrf(versionId, 2, resinPe)]);
    const [a, b] = saved.body.items;
    const changed = await putItems(versionId, [
      { ...xrf(versionId, 1, resinPe), inspectionItemSpecId: a.inspectionItemSpecId },
      { ...text(versionId, 2), inspectionItemSpecId: b.inspectionItemSpecId },
    ]);
    expect(changed.body.items.map((i) => i.xrfMaterialId)).toEqual([resinPe, null]);
    const stored = await prisma.inspection_item_spec.findUniqueOrThrow({ where: { inspection_item_spec_id: b.inspectionItemSpecId } });
    expect(stored.xrf_material_id).toBeNull();

    await request(app.getHttpServer())
      .post(`/api/quality/inspection-plan-versions/${versionId}:confirm`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', randomUUID())
      .expect(200);
    const revision = await request(app.getHttpServer())
      .post(`/api/quality/inspection-plan-versions/${versionId}:new-revision`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', randomUUID())
      .expect(201);
    const next = await request(app.getHttpServer())
      .get(`/api/quality/inspection-plan-versions/${revision.body.inspectionPlanVersionId}/items`)
      .set('Cookie', cookie)
      .expect(200);
    expect((next.body.items as ItemBody[]).map((i) => [i.dataTypeCode, i.xrfMaterialCode])).toEqual([
      ['XRF', 'RESIN-PE'],
      ['TEXT', null],
    ]);
  });

  // ── 도우미 ──────────────────────────────────────────────────────────────

  function xrf(versionId: number, sequenceNo: number, xrfMaterialId: number | null): Record<string, unknown> {
    return {
      inspectionPlanVersionId: versionId,
      sequenceNo,
      inspectionItemName: `부위 ${sequenceNo}`,
      dataTypeCode: 'XRF',
      xrfMaterialId,
      measurementCount: 1,
      requiredFlag: true,
      automaticJudgment: true,
    };
  }

  function text(versionId: number, sequenceNo: number): Record<string, unknown> {
    return {
      inspectionPlanVersionId: versionId,
      sequenceNo,
      inspectionItemName: `외관 ${sequenceNo}`,
      dataTypeCode: 'TEXT',
      measurementCount: 1,
      requiredFlag: true,
      automaticJudgment: true,
    };
  }

  function fields(body: { errors: { field: string; code: string }[] }): [string, string][] {
    return body.errors.map((e) => [e.field, e.code]);
  }

  async function draftVersion(): Promise<number> {
    planCounter += 1;
    const plan = await prisma.inspection_plan.create({
      data: { inspection_plan_code: `${PREFIX}-P${planCounter}`, inspection_plan_name: `XRF 기준 ${planCounter}`, inspection_type_code: 'OQC' },
    });
    const response = await request(app.getHttpServer())
      .post('/api/quality/inspection-plan-versions')
      .set('Cookie', cookie)
      .set('Idempotency-Key', randomUUID())
      .send({
        inspectionPlanId: Number(plan.inspection_plan_id),
        samplingMethodCode: 'FULL_INSPECTION',
        inspectionFrequencyCode: 'PRODUCTION_LOT',
      })
      .expect(201);
    return response.body.inspectionPlanVersionId;
  }

  async function putItems(
    versionId: number,
    items: Record<string, unknown>[],
  ): Promise<{ status: number; body: { items: ItemBody[]; errors: { field: string; code: string }[] } }> {
    const response = await request(app.getHttpServer())
      .put(`/api/quality/inspection-plan-versions/${versionId}/items`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', randomUUID())
      .send({ items });
    return { status: response.status, body: response.body };
  }

  async function login(): Promise<string[]> {
    const response = await request(app.getHttpServer())
      .post('/api/app/sessions')
      .set('Idempotency-Key', randomUUID())
      .send({ loginId: LOGIN_ID, password: PASSWORD })
      .expect(200);
    const raw: unknown = response.headers['set-cookie'];
    return Array.isArray(raw) ? (raw as string[]) : [String(raw)];
  }

  async function cleanup(): Promise<void> {
    planCounter = 0;
    const plans = await prisma.inspection_plan.findMany({ where: { inspection_plan_code: { startsWith: PREFIX } }, select: { inspection_plan_id: true } });
    const planIds = plans.map((row) => row.inspection_plan_id);
    await prisma.inspection_item_spec.deleteMany({ where: { inspection_plan_version: { inspection_plan_id: { in: planIds } } } });
    await prisma.inspection_plan_version.deleteMany({ where: { inspection_plan_id: { in: planIds } } });
    await prisma.inspection_plan.deleteMany({ where: { inspection_plan_id: { in: planIds } } });
    await prisma.xrf_material.deleteMany({ where: { material_code: { startsWith: PREFIX } } });
    const target = await prisma.app_user.findUnique({ where: { login_id: LOGIN_ID } });
    if (target) {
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
