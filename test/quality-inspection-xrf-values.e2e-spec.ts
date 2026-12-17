/**
 * 검사 결과의 XRF 원소 값 — 저장 · 서버 판정 · 확정 때 다시 판정 · 판정 변경 사유(사용자 결정 2026-12-17).
 * 결과 단위로 확정하는 옛 IQC(대상 LOT)로 잰다 — `:confirm` 과 확정 저장 둘 다 이 길이다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import Ajv2020 from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { hashPassword } from '../src/auth/password';
import { PrismaService } from '../src/prisma/prisma.service';

const LOGIN_ID = 'e2e-xrfval-probe';
const PASSWORD = 'XRF-값-검사-비밀번호';
const PREFIX = 'E2E_XRFVAL';
const ROLE = 'E2E_XRFVAL_ROLE';
const RESULTS = '/api/quality/inspection-results';
const INSPECTED_AT = '2026-09-10T05:00:00.000Z';

interface Element {
  elementCode: string;
  contentPpm?: number;
  notDetected?: boolean;
  limitPpm: number;
  judgmentCode?: string;
}

describe('검사 결과 XRF 원소 값 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let cookie: string[];
  const ids = { plant: 0n, uom: 0n, item: 0n, version: 0n, xrfSpec: 0, textSpec: 0, material: 0n, user: 0n };
  let seq = 0;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    await cleanup();
    await makeFixtures();
  });

  afterAll(async () => {
    await cleanup();
    await app.close();
  });

  beforeEach(async () => {
    // 한도를 시험마다 처음 값으로 — 확정 때 다시 판정하는 시험이 한도를 내린다.
    await prisma.xrf_material_limit.updateMany({ where: { xrf_material_id: ids.material, element_code: 'Pb' }, data: { upper_limit_ppm: 100 } });
  });

  it('⭐ 서버가 원소를 판정하고, 미입력이 남은 임시 저장만 보낸 측정 판정을 둔다', async () => {
    const requestId = await newRequest();
    const draft = await post(requestId, [xrf([{ elementCode: 'Pb', contentPpm: 50 }, { elementCode: 'Cd' }], 'REJECTED')]).expect(201);
    const resultId = draft.body.inspectionResultId as number;

    let [measurement] = await measurements(resultId);
    expect(measurement.judgmentCode).toBe('REJECTED');
    expect(await summaryOf(resultId)).toMatchObject({ measuredCount: 1, unmeasuredCount: 0 });
    // 보낸 순서(Pb · Cd)가 아니라 원소 공통코드 순서(Cd · Pb)로 쌓인다.
    expect(measurement.xrf.elements).toEqual([
      { elementCode: 'Cd', notDetected: false, limitPpm: 5 },
      { elementCode: 'Pb', contentPpm: 50, notDetected: false, limitPpm: 100, judgmentCode: 'ACCEPTED' },
    ]);

    await put(resultId, 1, [xrf([{ elementCode: 'Cd', notDetected: true }, { elementCode: 'Pb', contentPpm: 150 }], 'ACCEPTED')]).expect(200);
    [measurement] = await measurements(resultId);
    expect(measurement.judgmentCode).toBe('REJECTED');
    expect(measurement.xrf.elements.map((e) => [e.elementCode, e.judgmentCode])).toEqual([
      ['Cd', 'ACCEPTED'],
      ['Pb', 'REJECTED'],
    ]);

    // 요약 — XRF 부위는 값 칸을 안 써도 측정이고, 한도를 넘은 원소가 규격 밖 값이다.
    expect(await summaryOf(resultId)).toMatchObject({ measuredCount: 1, unmeasuredCount: 0, rejectedCount: 1, outOfSpecValues: ['Pb 150'], outOfSpecTotalCount: 1 });

    await put(resultId, 2, [xrf([{ elementCode: 'Pb', contentPpm: 100 }, { elementCode: 'Cd', contentPpm: 5 }], 'REJECTED')]).expect(200);
    [measurement] = await measurements(resultId);
    expect(measurement.judgmentCode).toBe('ACCEPTED');
  });

  it('⛔ XRF 항목의 모양 — 원소 값 필수 · 한 번 · 값 칸 비움 · 재질 원소만 · 한 번씩 · 함량과 ND 는 하나', async () => {
    const requestId = await newRequest();
    const bad = await post(requestId, [
      { ...xrf([]), xrf: undefined },
      { ...text(), xrf: { elements: [] } },
    ]).expect(400);
    expect(fields(bad.body)).toEqual([
      ['measurements[0].xrf', 'REQUIRED'],
      ['measurements[1].xrf', 'INVALID'],
    ]);

    const shaped = await post(requestId, [
      {
        ...xrf([
          { elementCode: 'Zn', contentPpm: 1 },
          { elementCode: 'Pb', contentPpm: 1 },
          { elementCode: 'Pb', contentPpm: 2 },
          { elementCode: 'Cd', contentPpm: 1, notDetected: true },
        ]),
        sampleNo: 2,
        numericValue: 3,
      },
    ]).expect(400);
    expect(fields(shaped.body)).toEqual([
      ['measurements[0].sampleNo', 'INVALID'],
      ['measurements[0]', 'INVALID'],
      ['measurements[0].xrf.elements[0].elementCode', 'INVALID'],
      ['measurements[0].xrf.elements[2].elementCode', 'INVALID'],
      ['measurements[0].xrf.elements[3].contentPpm', 'INVALID'],
    ]);
    expect(await prisma.inspection_result.count({ where: { inspection_request_id: BigInt(requestId) } })).toBe(0);
  });

  it('⭐ 성적서 첨부는 그 결과에 올린 것만 붙는다 — 처음 저장에는 붙일 수 없다', async () => {
    const requestId = await newRequest();
    const other = await attachment(999_999_999n);
    const first = await post(requestId, [xrf([{ elementCode: 'Pb', contentPpm: 1 }], 'ACCEPTED', { attachmentId: Number(other) })]).expect(400);
    expect(fields(first.body)).toEqual([['measurements[0].xrf.attachmentId', 'INVALID']]);

    const created = await post(requestId, [xrf([{ elementCode: 'Pb', contentPpm: 1 }])]).expect(201);
    const resultId = created.body.inspectionResultId as number;
    const own = await attachment(BigInt(resultId));
    await put(resultId, 1, [xrf([{ elementCode: 'Pb', contentPpm: 1 }], 'ACCEPTED', { attachmentId: Number(other) })]).expect(400);
    await put(resultId, 1, [xrf([{ elementCode: 'Pb', contentPpm: 1 }], 'ACCEPTED', { attachmentId: Number(own), sampleName: 'S-1', curveName: 'PE' })]).expect(200);
    const [measurement] = await measurements(resultId);
    expect(measurement.xrf).toMatchObject({ attachmentId: Number(own), sampleName: 'S-1', curveName: 'PE' });
  });

  it('⛔ 원소가 다 차지 않으면 확정 400 · 불합격 원소가 있는데 합격 확정이면 사유가 필요하고 비고 맨 앞에 남는다', async () => {
    const requestId = await newRequest();
    const created = await post(requestId, [xrf([{ elementCode: 'Pb', contentPpm: 150 }])], { acceptedQty: 100 }).expect(201);
    const resultId = created.body.inspectionResultId as number;

    const incomplete = await confirm(resultId, 1, { overallJudgmentCode: 'ACCEPTED' }).expect(400);
    expect(incomplete.body.errors).toEqual([expect.objectContaining({ scope: 'screen', code: 'REQUIRED', message: expect.stringContaining('Cd') })]);

    await put(resultId, 1, [xrf([{ elementCode: 'Pb', contentPpm: 150 }, { elementCode: 'Cd', notDetected: true }])]).expect(200);
    const noReason = await confirm(resultId, 2, { overallJudgmentCode: 'ACCEPTED' }).expect(400);
    expect(fields(noReason.body)).toEqual([['judgmentChangeReason', 'REQUIRED']]);

    const ok = await confirm(resultId, 2, { overallJudgmentCode: 'ACCEPTED', judgmentChangeReason: '고객 특채' }).expect(200);
    expect(ok.body.remarks).toBe('[판정 변경 사유] 고객 특채');
  });

  it('⭐ 확정은 재질의 지금 한도로 다시 적고 다시 판정한다', async () => {
    const requestId = await newRequest();
    const created = await post(requestId, [xrf([{ elementCode: 'Pb', contentPpm: 80 }, { elementCode: 'Cd', notDetected: true }])], { acceptedQty: 100 }).expect(201);
    const resultId = created.body.inspectionResultId as number;
    expect((await measurements(resultId))[0].judgmentCode).toBe('ACCEPTED');

    await prisma.xrf_material_limit.updateMany({ where: { xrf_material_id: ids.material, element_code: 'Pb' }, data: { upper_limit_ppm: 50 } });
    await confirm(resultId, 1, { overallJudgmentCode: 'ACCEPTED' }).expect(400);
    await confirm(resultId, 1, { overallJudgmentCode: 'ACCEPTED', judgmentChangeReason: '한도 강화 전 생산분' }).expect(200);

    const [measurement] = await measurements(resultId);
    expect(measurement.judgmentCode).toBe('REJECTED');
    expect(measurement.xrf.elements.find((e) => e.elementCode === 'Pb')).toMatchObject({ limitPpm: 50, judgmentCode: 'REJECTED' });
  });

  it('⛔ 확정 저장(statusCode=CONFIRMED)도 원소가 다 차야 하고, 불합격 원소의 합격 확정에 사유가 필요하다', async () => {
    const requestId = await newRequest();
    const confirmed = { statusCode: 'CONFIRMED', acceptedQty: 100, overallJudgmentCode: 'ACCEPTED' };
    await post(requestId, [xrf([{ elementCode: 'Pb', contentPpm: 1 }])], confirmed).expect(400);
    const rejected = await post(requestId, [xrf([{ elementCode: 'Pb', contentPpm: 101 }, { elementCode: 'Cd', contentPpm: 0 }], 'ACCEPTED')], confirmed).expect(400);
    expect(fields(rejected.body)).toEqual([['judgmentChangeReason', 'REQUIRED']]);
    expect(await prisma.inspection_result.count({ where: { inspection_request_id: BigInt(requestId) } })).toBe(0);

    await post(requestId, [xrf([{ elementCode: 'Pb', contentPpm: 100 }, { elementCode: 'Cd', contentPpm: 0 }])], confirmed).expect(201);
  });

  // ── 도우미 ──────────────────────────────────────────────────────────────

  function xrf(
    elements: { elementCode: string; contentPpm?: number; notDetected?: boolean }[],
    judgmentCode = 'ACCEPTED',
    reading: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return { inspectionItemSpecId: ids.xrfSpec, sampleNo: 1, judgmentCode, measuredAt: INSPECTED_AT, xrf: { ...reading, elements } };
  }

  function text(): Record<string, unknown> {
    return { inspectionItemSpecId: ids.textSpec, sampleNo: 1, textValue: '양호', judgmentCode: 'ACCEPTED', measuredAt: INSPECTED_AT };
  }

  function fields(body: { errors: { field?: string; code: string }[] }): [string | undefined, string][] {
    return body.errors.map((e) => [e.field, e.code]);
  }

  function post(requestId: number, items: Record<string, unknown>[], extra: Record<string, unknown> = {}): request.Test {
    return request(app.getHttpServer())
      .post(RESULTS)
      .set('Cookie', cookie)
      .set('Idempotency-Key', randomUUID())
      .send({
        inspectionRequestId: requestId,
        inspectedQty: 100,
        acceptedQty: 0,
        rejectedQty: 0,
        heldQty: 0,
        uomId: Number(ids.uom),
        inspectedAt: INSPECTED_AT,
        statusCode: 'DRAFT',
        measurements: items,
        ...extra,
      });
  }

  function put(resultId: number, version: number, items: Record<string, unknown>[]): request.Test {
    return request(app.getHttpServer())
      .put(`${RESULTS}/${resultId}`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', randomUUID())
      .set('If-Match', String(version))
      .send({ measurements: items });
  }

  function confirm(resultId: number, version: number, body: Record<string, unknown>): request.Test {
    return request(app.getHttpServer())
      .post(`${RESULTS}/${resultId}:confirm`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', randomUUID())
      .set('If-Match', String(version))
      .send(body);
  }

  async function measurements(resultId: number): Promise<{ judgmentCode: string; xrf: { attachmentId?: number; sampleName?: string; curveName?: string; elements: Element[] } }[]> {
    const response = await request(app.getHttpServer()).get(`${RESULTS}/${resultId}/measurements`).set('Cookie', cookie).expect(200);
    const validate = validator('GET /quality/inspection-results/{inspectionResultId}/measurements');
    expect(validate(response.body)).toBe(true);
    expect(validate.errors ?? []).toEqual([]);
    return response.body.items;
  }

  async function summaryOf(resultId: number): Promise<Record<string, unknown>> {
    const response = await request(app.getHttpServer()).get(`${RESULTS}/${resultId}/measurement-summary`).set('Cookie', cookie).expect(200);
    return (response.body.items as { inspectionItemSpecId: number }[]).find((item) => item.inspectionItemSpecId === ids.xrfSpec) as Record<string, unknown>;
  }

  async function attachment(targetId: bigint): Promise<bigint> {
    const row = await prisma.attachment.create({
      data: { target_type_code: 'INSPECTION_RESULT', target_id: targetId, file_name: `${PREFIX}.pdf`, storage_key: `${PREFIX}/${randomUUID()}`, mime_type: 'application/pdf', file_size: 1, uploaded_by: ids.user },
    });
    return row.attachment_id;
  }

  async function newRequest(): Promise<number> {
    seq += 1;
    const lot = await prisma.lot.create({
      data: {
        lot_no: `${PREFIX}-LOT-${seq}`, item_id: ids.item, lot_type_code: 'RAW_MATERIAL', plant_id: ids.plant, initial_qty: 100,
        uom_id: ids.uom, source_type_code: 'INBOUND_RECEIPT_LINE', source_id: ids.plant, status_code: 'INSPECTION_PENDING',
      },
    });
    const row = await prisma.inspection_request.create({
      data: {
        inspection_request_no: `${PREFIX}-IR-${seq}`, inspection_type_code: 'IQC', inspection_plan_version_id: ids.version,
        target_type_code: 'LOT', target_id: lot.lot_id, item_id: ids.item, lot_id: lot.lot_id, target_qty: 100, uom_id: ids.uom,
        status_code: 'REQUESTED', requested_at: new Date('2026-09-01T00:00:00.000Z'),
      },
    });
    return Number(row.inspection_request_id);
  }

  function validator(operation: string) {
    const contract = JSON.parse(readFileSync(join(__dirname, '../contracts/quality-03품질.json'), 'utf8')) as object;
    const [method, path] = operation.split(' ');
    const pointer = `/paths/${path.replace(/~/g, '~0').replace(/\//g, '~1')}/${method.toLowerCase()}/responses/200/content/application~1json/schema`;
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    addFormats(ajv);
    for (const f of ['int64', 'int32', 'double', 'float', 'binary', 'password']) ajv.addFormat(f, true);
    ajv.addSchema(contract, 'https://omf-mes.invalid/contract');
    return ajv.compile({ $ref: `https://omf-mes.invalid/contract#${pointer}` });
  }

  async function makeFixtures(): Promise<void> {
    const entity = await prisma.legal_entity.create({
      data: { legal_entity_code: `${PREFIX}-LE`, legal_entity_name: 'XRF 값 법인', country_code: 'VN', timezone_code: 'Asia/Ho_Chi_Minh' },
    });
    const unit = await prisma.business_unit.create({
      data: { legal_entity_id: entity.legal_entity_id, business_unit_code: `${PREFIX}-BU`, business_unit_name: 'XRF 값 사업부' },
    });
    const plant = await prisma.plant.create({
      data: { legal_entity_id: entity.legal_entity_id, plant_code: `${PREFIX}-P`, plant_name: 'XRF 값 공장', timezone_code: 'Asia/Ho_Chi_Minh' },
    });
    ids.plant = plant.plant_id;
    ids.uom = (await prisma.uom.findFirstOrThrow()).uom_id;
    ids.item = (
      await prisma.item.create({
        data: { item_code: `${PREFIX}-IT`, item_name: 'XRF 값 품목', item_type_code: 'RAW_MATERIAL', base_uom_id: ids.uom, lot_controlled: true },
      })
    ).item_id;
    // 원소 둘짜리 재질 — 공통코드 순서는 Cd(50) 다음 Pb(70)다.
    const material = await prisma.xrf_material.create({
      data: {
        material_code: `${PREFIX}-MAT`, material_name: 'XRF 값 재질',
        xrf_material_limit: { create: [{ element_code: 'Pb', upper_limit_ppm: 100 }, { element_code: 'Cd', upper_limit_ppm: 5 }] },
      },
    });
    ids.material = material.xrf_material_id;
    const plan = await prisma.inspection_plan.create({
      data: { inspection_plan_code: `${PREFIX}-PLAN`, inspection_plan_name: 'XRF 값 기준', inspection_type_code: 'IQC', item_id: ids.item },
    });
    const version = await prisma.inspection_plan_version.create({
      data: {
        inspection_plan_id: plan.inspection_plan_id, plan_version: 1, effective_from: new Date('2026-01-01T00:00:00.000Z'),
        sampling_method_code: 'FULL', inspection_frequency_code: 'EVERY_LOT', status_code: 'ACTIVE',
      },
    });
    ids.version = version.inspection_plan_version_id;
    const spec = (sequence_no: number, data_type_code: string, xrf_material_id: bigint | null) =>
      prisma.inspection_item_spec.create({
        data: {
          inspection_plan_version_id: version.inspection_plan_version_id, sequence_no, inspection_item_code: `${PREFIX}-S${sequence_no}`,
          inspection_item_name: `부위${sequence_no}`, data_type_code, xrf_material_id,
        },
      });
    ids.xrfSpec = Number((await spec(1, 'XRF', material.xrf_material_id)).inspection_item_spec_id);
    ids.textSpec = Number((await spec(2, 'TEXT', null)).inspection_item_spec_id);

    const user = await prisma.app_user.create({ data: { login_id: LOGIN_ID, user_name: 'XRF 값 검사', status_code: 'EMPLOYED' } });
    await prisma.user_credential.create({ data: { app_user_id: user.app_user_id, password_hash: await hashPassword(PASSWORD) } });
    ids.user = user.app_user_id;
    await prisma.worker.create({
      data: { worker_no: `${PREFIX}-WK`, worker_name: 'XRF 검사원', business_unit_id: unit.business_unit_id, plant_id: plant.plant_id, app_user_id: user.app_user_id, status_code: 'EMPLOYED' },
    });
    const role = await prisma.role.create({ data: { role_code: ROLE, role_name: 'XRF 값 검사용' } });
    await prisma.role_permission.createMany({ data: ['W-01-01', 'W-03-11', 'W-04-03'].map((permission_code) => ({ role_id: role.role_id, permission_code })) });
    await prisma.user_role.create({ data: { app_user_id: user.app_user_id, role_id: role.role_id } });
    const login = await request(app.getHttpServer())
      .post('/api/app/sessions')
      .set('Idempotency-Key', randomUUID())
      .send({ loginId: LOGIN_ID, password: PASSWORD })
      .expect(200);
    const raw: unknown = login.headers['set-cookie'];
    cookie = Array.isArray(raw) ? (raw as string[]) : [String(raw)];
  }

  async function cleanup(): Promise<void> {
    const scope = { inspection_request: { inspection_request_no: { startsWith: PREFIX } } };
    await prisma.inspection_measurement.deleteMany({ where: { inspection_result: scope } });
    await prisma.attachment.deleteMany({ where: { file_name: `${PREFIX}.pdf` } });
    await prisma.inspection_result.deleteMany({ where: scope });
    await prisma.inspection_request.deleteMany({ where: { inspection_request_no: { startsWith: PREFIX } } });
    await prisma.inspection_item_spec.deleteMany({ where: { inspection_item_code: { startsWith: PREFIX } } });
    await prisma.inspection_plan_version.deleteMany({ where: { inspection_plan: { inspection_plan_code: { startsWith: PREFIX } } } });
    await prisma.inspection_plan.deleteMany({ where: { inspection_plan_code: { startsWith: PREFIX } } });
    await prisma.xrf_material.deleteMany({ where: { material_code: { startsWith: PREFIX } } });
    await prisma.lot_status_event.deleteMany({ where: { lot: { plant: { plant_code: { startsWith: PREFIX } } } } });
    await prisma.lot_hold.deleteMany({ where: { lot: { plant: { plant_code: { startsWith: PREFIX } } } } });
    await prisma.worker.deleteMany({ where: { worker_no: { startsWith: PREFIX } } });
    await prisma.lot.deleteMany({ where: { plant: { plant_code: { startsWith: PREFIX } } } });
    await prisma.item.deleteMany({ where: { item_code: { startsWith: PREFIX } } });
    await prisma.plant.deleteMany({ where: { plant_code: { startsWith: PREFIX } } });
    await prisma.business_unit.deleteMany({ where: { business_unit_code: { startsWith: PREFIX } } });
    await prisma.legal_entity.deleteMany({ where: { legal_entity_code: { startsWith: PREFIX } } });
    const user = await prisma.app_user.findUnique({ where: { login_id: LOGIN_ID } });
    if (user) {
      await prisma.user_role.deleteMany({ where: { app_user_id: user.app_user_id } });
      await prisma.idempotency_record.deleteMany({ where: { app_user_id: user.app_user_id } });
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
