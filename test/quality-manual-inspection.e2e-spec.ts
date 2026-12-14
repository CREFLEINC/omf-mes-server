/**
 * 검사 수동 등록(사용자 결정 2026-12-15) — 관리웹이 자동 의뢰가 없는 공정의 검사 결과를 의뢰+결과 한 번에 남긴다.
 * 판정은 기록만 남는다: LOT 상태 · 부적합 · 보류가 그대로이고, 실적 등록이 W/O 로 PQC 의뢰를 찾는 조회에도 잡히지 않는다.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import Ajv2020 from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { SESSION_COOKIE } from '../src/auth/session-cookie';
import { PrismaService } from '../src/prisma/prisma.service';

const PREFIX = 'MANINS';
const PATH = '/api/quality/inspection-requests:manual';
const INSPECTED_AT = '2026-12-15T03:00:00.000Z';

function validator() {
  const contract = JSON.parse(readFileSync(join(__dirname, '../contracts/quality-03품질.json'), 'utf8')) as object;
  const pointer = '/paths/~1quality~1inspection-requests:manual/post/responses/201/content/application~1json/schema';
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  for (const f of ['int64', 'int32', 'double', 'float', 'binary', 'password']) ajv.addFormat(f, true);
  ajv.addSchema(contract, 'https://omf-mes.invalid/contract');
  return ajv.compile({ $ref: `https://omf-mes.invalid/contract#${pointer}` });
}

describe('검사 수동 등록 (e2e · 사용자 결정 2026-12-15)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const cookies: Record<string, string> = {};
  const ids: Record<string, bigint> = {};
  const validate = validator();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    await cleanup();
    const businessUnit = await prisma.business_unit.findFirstOrThrow({ select: { business_unit_id: true } });
    const plant = await prisma.plant.findFirstOrThrow({ select: { plant_id: true } });
    for (const [name, permission, linked] of [['pqc', 'W-03-11', true], ['iqc', 'W-01-01', true], ['unlinked', 'W-03-11', false]] as const) {
      const user = await prisma.app_user.create({ data: { login_id: `${PREFIX}-${name}`, user_name: PREFIX, status_code: 'EMPLOYED' } });
      const role = await prisma.role.create({ data: { role_code: `${PREFIX}-${name}`, role_name: PREFIX } });
      await prisma.role_permission.create({ data: { role_id: role.role_id, permission_code: permission } });
      await prisma.user_role.create({ data: { app_user_id: user.app_user_id, role_id: role.role_id } });
      if (linked) {
        await prisma.worker.create({ data: { worker_no: `${PREFIX}-${name}`, worker_name: `${PREFIX} 검사원`, app_user_id: user.app_user_id,
          business_unit_id: businessUnit.business_unit_id, plant_id: plant.plant_id, status_code: 'EMPLOYED' } });
      }
      cookies[name] = `${SESSION_COOKIE}=${app.get(JwtService).sign({ sub: Number(user.app_user_id), typ: 'session' })}`;
    }
    ids.uom = (await prisma.uom.findFirstOrThrow({ select: { uom_id: true } })).uom_id;
    for (const name of ['item', 'other']) {
      ids[name] = (await prisma.item.create({
        data: { item_code: `${PREFIX}-${name}`, item_name: name, item_type_code: 'FINISHED', base_uom_id: ids.uom },
      })).item_id;
    }
    ids.process = (await prisma.process.create({ data: { process_code: PREFIX, process_name: `${PREFIX} 사출`, process_type_code: 'ASSEMBLY' } })).process_id;
    ids.otherProcess = (await prisma.process.create({ data: { process_code: `${PREFIX}-2`, process_name: PREFIX, process_type_code: 'ASSEMBLY' } })).process_id;
    ids.line = (await prisma.production_line.create({ data: { plant_id: plant.plant_id, line_code: PREFIX, line_name: `${PREFIX} 라인` } })).production_line_id;
    ids.supplier = (await prisma.partner.create({ data: { partner_code: PREFIX, partner_name: `${PREFIX} 공급사` } })).partner_id;
    const routing = await prisma.routing.create({ data: { item_id: ids.item, routing_code: PREFIX, routing_version: 1, status_code: 'ACTIVE' } });
    const operation = await prisma.routing_operation.create({
      data: { routing_id: routing.routing_id, operation_seq: 10, process_id: ids.process, operation_name: '사출' },
    });
    ids.workOrder = (await prisma.work_order.create({
      data: {
        work_order_no: `${PREFIX}-WO`, routing_operation_id: operation.routing_operation_id, item_id: ids.item, order_qty: 100,
        uom_id: ids.uom, status_code: 'IN_PROGRESS',
      },
    })).work_order_id;
    ids.lot = (await prisma.lot.create({
      data: {
        lot_no: `${PREFIX}-LOT`, item_id: ids.item, lot_type_code: 'PRODUCTION', plant_id: plant.plant_id, initial_qty: 100, uom_id: ids.uom,
        source_type_code: 'WORK_ORDER', source_id: ids.workOrder, status_code: 'INSPECTION_PENDING',
      },
    })).lot_id;
    ids.plan = await planVersion(ids.item, 'PQC', ids.process);
    ids.spec = (await prisma.inspection_item_spec.create({
      data: { inspection_plan_version_id: ids.plan, sequence_no: 1, inspection_item_code: `${PREFIX}-S`, inspection_item_name: '외경', data_type_code: 'NUMERIC' },
    })).inspection_item_spec_id;
    ids.otherPlan = await planVersion(ids.other, 'PQC', ids.process);
  });

  afterAll(async () => {
    try {
      await cleanup();
    } finally {
      await app.close();
    }
  });

  const post = (body: object, cookie = cookies.pqc, key: string = randomUUID()) =>
    request(app.getHttpServer()).post(PATH).set('Cookie', cookie).set('Idempotency-Key', key).send(body);

  const pqc = () => ({
    inspectionTypeCode: 'PQC', itemId: Number(ids.item), lotId: Number(ids.lot), processId: Number(ids.process),
    workOrderId: Number(ids.workOrder), productionLineId: Number(ids.line), inspectionPlanVersionId: Number(ids.plan),
    targetQty: 100, uomId: Number(ids.uom), inspectedQty: 10, acceptedQty: 8, rejectedQty: 2, heldQty: 0,
    overallJudgmentCode: 'REJECTED', inspectedAt: INSPECTED_AT, remarks: '중간 공정 검사',
    measurements: [{ inspectionItemSpecId: Number(ids.spec), sampleNo: 1, numericValue: 12.5, judgmentCode: 'REJECTED', measuredAt: INSPECTED_AT }],
  });

  it('PQC — 의뢰 완료 · 결과 확정으로 생기고 연결이 상세에 실린다 · 불합격이어도 LOT · 부적합 · 실적의 PQC 조회는 그대로다 · 재전송은 같은 의뢰', async () => {
    const key = randomUUID();
    const response = await post(pqc(), cookies.pqc, key).expect(201);
    expect(validate(response.body) ? [] : validate.errors).toEqual([]);
    const id = response.body.inspectionRequestId as number;
    expect(response.body).toMatchObject({
      inspectionTypeCode: 'PQC', targetTypeCode: 'MANUAL', targetId: id, statusCode: 'COMPLETED', overallJudgmentCode: 'REJECTED',
      inspectionPlanVersionId: Number(ids.plan), processId: Number(ids.process), processName: `${PREFIX} 사출`,
      productionLineId: Number(ids.line), productionLineName: `${PREFIX} 라인`, workOrderId: Number(ids.workOrder),
      lotId: Number(ids.lot), lotNo: `${PREFIX}-LOT`, itemCode: `${PREFIX}-item`,
    });
    expect(response.body.results).toEqual([expect.objectContaining({
      seqNo: 1, statusCode: 'CONFIRMED', overallJudgmentCode: 'REJECTED', inspectedQty: 10, rejectedQty: 2, inspectorName: `${PREFIX} 검사원`,
    })]);

    const resultId = BigInt(response.body.results[0].inspectionResultId);
    expect(await prisma.lot.findUniqueOrThrow({ where: { lot_id: ids.lot }, select: { status_code: true } })).toEqual({ status_code: 'INSPECTION_PENDING' });
    expect(await prisma.nonconformance.count({ where: { inspection_result_id: resultId } })).toBe(0);
    expect(await prisma.inspection_measurement.count({ where: { inspection_result_id: resultId } })).toBe(1);
    // 실적 등록(`releaseUninspectedLots`)이 W/O 의 PQC 의뢰를 찾는 조건 그대로 — 수동 건이 끼면 실적의 LOT 이 검사 대기에 묶인다.
    expect(await prisma.inspection_request.count({ where: { work_order_id: ids.workOrder, inspection_type_code: 'PQC' } })).toBe(0);
    expect(await prisma.inspection_request_event.findMany({
      where: { inspection_request_id: BigInt(id) }, select: { event_type_code: true, inspection_result_id: true },
    })).toEqual([{ event_type_code: 'MANUAL_CREATED', inspection_result_id: resultId }]);

    const again = await post(pqc(), cookies.pqc, key).expect(201);
    expect(again.body.inspectionRequestId).toBe(id);
    expect(await prisma.inspection_request.count({ where: { item_id: ids.item, target_type_code: 'MANUAL' } })).toBe(1);
  });

  it('IQC — 공급사를 실어 기준 없이 등록한다 · PQC 화면 권한만 있으면 403 · 계정에 작업자가 없으면 400', async () => {
    const iqc = {
      inspectionTypeCode: 'IQC', itemId: Number(ids.other), supplierId: Number(ids.supplier), targetQty: 50, uomId: Number(ids.uom),
      inspectedQty: 5, acceptedQty: 5, rejectedQty: 0, heldQty: 0, overallJudgmentCode: 'ACCEPTED', inspectedAt: INSPECTED_AT,
    };
    const created = await post(iqc, cookies.iqc).expect(201);
    expect(created.body).toMatchObject({ targetTypeCode: 'MANUAL', supplierId: Number(ids.supplier), supplierName: `${PREFIX} 공급사` });
    expect(created.body).not.toHaveProperty('inspectionPlanVersionId');

    const denied = await post(iqc, cookies.pqc).expect(403);
    expect(denied.body.errors).toEqual([expect.objectContaining({ code: 'PERMISSION_DENIED' })]);
    const unlinked = await post(pqc(), cookies.unlinked).expect(400);
    expect(unlinked.body.errors).toEqual([expect.objectContaining({ field: 'X-Worker-No', code: 'REQUIRED' })]);
  });

  it('⛔ 400 — PQC 공정 없음 · 다른 종류의 칸 · LOT 품목 · 기준의 품목·공정 · 기준 밖 항목 · 기준 없는 측정치 · 수량 합', async () => {
    const { processId: _process, ...noProcess } = pqc();
    const { inspectionPlanVersionId: _plan, ...noPlan } = pqc();
    const cases: [object, string][] = [
      [noProcess, 'processId'],
      [{ ...pqc(), supplierId: Number(ids.supplier) }, 'supplierId'],
      [{ ...pqc(), itemId: Number(ids.other), inspectionPlanVersionId: Number(ids.otherPlan), measurements: [] }, 'lotId'],
      [{ ...pqc(), inspectionPlanVersionId: Number(ids.otherPlan), measurements: [] }, 'inspectionPlanVersionId'],
      [{ ...pqc(), processId: Number(ids.otherProcess) }, 'inspectionPlanVersionId'],
      [{ ...pqc(), measurements: [{ ...pqc().measurements[0], inspectionItemSpecId: 999999999 }] }, 'measurements[0].inspectionItemSpecId'],
      [noPlan, 'measurements'],
      [{ ...pqc(), acceptedQty: 9 }, 'inspectedQty'],
    ];
    for (const [body, field] of cases) {
      const response = await post(body).expect(400);
      expect([field, response.body.errors]).toEqual([field, [expect.objectContaining({ field })]]);
    }
    expect(await prisma.inspection_request.count({ where: { item_id: ids.other, inspection_type_code: 'PQC' } })).toBe(0);
  });

  let planSeq = 0;
  async function planVersion(itemId: bigint, type: string, processId: bigint): Promise<bigint> {
    planSeq += 1;
    const header = await prisma.inspection_plan.create({
      data: { inspection_plan_code: `${PREFIX}-P${planSeq}`, inspection_plan_name: PREFIX, item_id: itemId, process_id: processId, inspection_type_code: type },
    });
    return (await prisma.inspection_plan_version.create({
      data: {
        inspection_plan_id: header.inspection_plan_id, plan_version: 1, effective_from: new Date('2026-01-01T00:00:00.000Z'),
        sampling_method_code: 'FULL', inspection_frequency_code: 'EVERY_LOT', status_code: 'CONFIRMED',
      },
    })).inspection_plan_version_id;
  }

  async function cleanup(): Promise<void> {
    const items = `SELECT item_id FROM mdm.item WHERE item_code LIKE '${PREFIX}%'`;
    const requests = `SELECT inspection_request_id FROM quality.inspection_request WHERE item_id IN (${items})`;
    const results = `SELECT inspection_result_id FROM quality.inspection_result WHERE inspection_request_id IN (${requests})`;
    const plans = `SELECT inspection_plan_id FROM quality.inspection_plan WHERE inspection_plan_code LIKE '${PREFIX}%'`;
    for (const sql of [
      `DELETE FROM quality.inspection_request_event WHERE inspection_request_id IN (${requests})`,
      `DELETE FROM quality.inspection_measurement WHERE inspection_result_id IN (${results})`,
      `DELETE FROM quality.inspection_result WHERE inspection_request_id IN (${requests})`,
      `DELETE FROM quality.inspection_request_manual WHERE inspection_request_id IN (${requests})`,
      `DELETE FROM quality.inspection_request WHERE item_id IN (${items})`,
      `DELETE FROM quality.inspection_item_spec WHERE inspection_plan_version_id IN (SELECT inspection_plan_version_id FROM quality.inspection_plan_version WHERE inspection_plan_id IN (${plans}))`,
      `DELETE FROM quality.inspection_plan_version WHERE inspection_plan_id IN (${plans})`,
      `DELETE FROM quality.inspection_plan WHERE inspection_plan_code LIKE '${PREFIX}%'`,
      `DELETE FROM trace.lot WHERE lot_no LIKE '${PREFIX}%'`,
      `DELETE FROM production.work_order WHERE work_order_no LIKE '${PREFIX}%'`,
      `DELETE FROM planning.routing_operation WHERE routing_id IN (SELECT routing_id FROM planning.routing WHERE routing_code LIKE '${PREFIX}%')`,
      `DELETE FROM planning.routing WHERE routing_code LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.production_line WHERE line_code LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.process WHERE process_code LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.partner WHERE partner_code LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.item WHERE item_code LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.worker WHERE worker_no LIKE '${PREFIX}%'`,
    ]) {
      await prisma.$executeRawUnsafe(sql);
    }
    const roles = { role_code: { startsWith: `${PREFIX}-` } };
    await prisma.user_role.deleteMany({ where: { role: roles } });
    await prisma.role_permission.deleteMany({ where: { role: roles } });
    await prisma.role.deleteMany({ where: roles });
    await prisma.idempotency_record.deleteMany({ where: { app_user: { login_id: { startsWith: `${PREFIX}-` } } } });
    await prisma.app_user.deleteMany({ where: { login_id: { startsWith: `${PREFIX}-` } } });
  }
});
