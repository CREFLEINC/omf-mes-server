/**
 * 생산 창고 OQC 판정 저장(POP P-04-11 · 사용자 결정 2026-12-16) — `POST /quality/lot-oqc-inspections` 합격·보류.
 * 바탕(공장·창고·품목·단말)은 출하 단순화 픽스처를 쓴다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { ShipmentSimplifiedFixture } from './support/shipment-simplified-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const INSPECTED_AT = '2026-12-16T03:00:00.000Z';

describe('생산 창고 OQC 판정 저장 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let f: ShipmentSimplifiedFixture;
  let specId: number;
  let otherSpecId: number;
  const validate = contractValidator('quality-03품질.json', 'POST /quality/lot-oqc-inspections', 201);

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    f = new ShipmentSimplifiedFixture(app, prisma);
    await f.setup();
    specId = await oqcPlan('OQC', f.ids.itemA);
    otherSpecId = await oqcPlan('OTHER', f.ids.itemB);
  }, 120_000);

  afterAll(async () => {
    await prisma.inspection_plan.updateMany({ where: { inspection_plan_code: { startsWith: `${f.run}-` } }, data: { is_active: false } });
    await app.close();
  });

  async function oqcPlan(code: string, itemId: bigint): Promise<number> {
    const plan = await prisma.inspection_plan.create({ data: {
      inspection_plan_code: `${f.run}-${code}`, inspection_plan_name: code, inspection_type_code: 'OQC', item_id: itemId,
    } });
    const version = await prisma.inspection_plan_version.create({ data: {
      inspection_plan_id: plan.inspection_plan_id, plan_version: 1, sampling_method_code: 'FULL', status_code: 'CONFIRMED',
      effective_from: new Date('2026-01-01T00:00:00.000Z'),
    } });
    const spec = await prisma.inspection_item_spec.create({ data: {
      inspection_plan_version_id: version.inspection_plan_version_id, sequence_no: 1, inspection_item_code: 'A', inspection_item_name: '외관', data_type_code: 'BOOLEAN',
    } });
    return Number(spec.inspection_item_spec_id);
  }

  async function makeLot(status = 'NORMAL') {
    const lot = await f.lot({ balances: [{ warehouse: 'wh1', qty: 25 }, { warehouse: 'wh2', qty: 20 }, { warehouse: 'defect', qty: 5 }], status });
    await prisma.lot.update({ where: { lot_id: BigInt(lot.lotId) }, data: { lot_type_code: 'PRODUCTION' } });
    return lot;
  }

  const judge = (lotId: number, overallJudgmentCode: string, extra: Record<string, unknown> = {}, key: string = randomUUID()) =>
    f.asTerminal(f.http().post('/api/quality/lot-oqc-inspections').set('Idempotency-Key', key), f.pop)
      .send({ lotId, overallJudgmentCode, inspectedAt: INSPECTED_AT, ...extra });
  const lotStatus = async (lotId: number) => (await prisma.lot.findUniqueOrThrow({ where: { lot_id: BigInt(lotId) } })).status_code;
  const requestsOf = (lotId: number) => prisma.inspection_request.findMany({
    where: { lot_id: BigInt(lotId), inspection_type_code: 'OQC' }, include: { inspection_result: { orderBy: { inspection_round: 'asc' } } },
  });

  it('제품 입고 전 LOT 을 합격시키면 검사 수량은 입고 전 수량이다', async () => {
    const lot = await f.lot({ balances: [] });
    await prisma.lot.update({ where: { lot_id: BigInt(lot.lotId) }, data: { lot_type_code: 'PRODUCTION' } });
    const worker = await prisma.worker.findFirstOrThrow({ where: { worker_no: f.pop.workerNo } });
    const result = await prisma.production_result.create({ data: {
      production_result_no: `${f.run}-R-${lot.lotId}`, work_order_id: f.ids.workOrder, result_sequence: lot.lotId, good_qty: 30, uom_id: f.ids.uom,
      result_source_code: 'MANUAL', occurred_at: new Date(), worker_id: worker.worker_id, status_code: 'CONFIRMED', idempotency_key: `${f.run}-R-${lot.lotId}`,
    } });
    await prisma.production_result_lot_allocation.create({ data: {
      production_result_id: result.production_result_id, lot_id: BigInt(lot.lotId), allocated_qty: 30, uom_id: f.ids.uom,
    } });

    await judge(lot.lotId, 'ACCEPTED', {
      measurements: [{ inspectionItemSpecId: specId, sampleNo: 1, booleanValue: true, judgmentCode: 'ACCEPTED', measuredAt: INSPECTED_AT }],
    }).expect(201);

    const [made] = await requestsOf(lot.lotId);
    expect(made.target_qty.toNumber()).toBe(30);
    expect(made.inspection_result[0].accepted_qty.toNumber()).toBe(30);
  });

  it('합격하면 바로 확정되고 수량은 불량창고를 뺀 제품 창고 재고다', async () => {
    const lot = await makeLot();
    const { body } = await judge(lot.lotId, 'ACCEPTED', {
      measurements: [{ inspectionItemSpecId: specId, sampleNo: 1, booleanValue: true, judgmentCode: 'ACCEPTED', measuredAt: INSPECTED_AT }],
    }).expect(201);

    expect(validate(body)).toBe(true);
    expect(body).toMatchObject({ round: 1, overallJudgmentCode: 'ACCEPTED', lotStatusCode: 'NORMAL' });
    const [made, ...rest] = await requestsOf(lot.lotId);
    expect(rest).toEqual([]);
    expect(made).toMatchObject({ target_type_code: 'LOT', target_id: BigInt(lot.lotId), status_code: 'COMPLETED' });
    expect(made.inspection_result).toHaveLength(1);
    const [result] = made.inspection_result;
    expect([Number(result.inspected_qty), Number(result.accepted_qty), Number(result.held_qty)]).toEqual([45, 45, 0]);
    expect(result).toMatchObject({ status_code: 'CONFIRMED', inspector_id: f.pop.workerId, terminal_id: f.pop.terminalId });
    expect(await prisma.inspection_measurement.count({ where: { inspection_result_id: result.inspection_result_id } })).toBe(1);
    expect(await prisma.lot_status_event.findFirst({ where: { lot_id: BigInt(lot.lotId) } }))
      .toMatchObject({ transition_code: 'C4', changed_worker_id: f.pop.workerId, source_document_id: result.inspection_result_id });
  });

  it('PQC 판정 전인 LOT 은 합격으로 풀리지 않는다', async () => {
    const lot = await makeLot('INSPECTION_PENDING');

    expect((await judge(lot.lotId, 'ACCEPTED').expect(409)).body.code).toBe('PQC_PENDING');
    expect(await lotStatus(lot.lotId)).toBe('INSPECTION_PENDING');
    expect(await requestsOf(lot.lotId)).toEqual([]);
  });

  it('보류하면 검사 대기가 되고, 재검 사유를 실어 합격하면 같은 의뢰의 2회차로 정상이 된다', async () => {
    const lot = await makeLot();
    expect((await judge(lot.lotId, 'HELD').expect(201)).body).toMatchObject({ round: 1, lotStatusCode: 'INSPECTION_PENDING' });

    const refused = await judge(lot.lotId, 'ACCEPTED').expect(400);
    expect(refused.body.errors[0]).toMatchObject({ field: 'reinspectionReasonCode', code: 'REINSPECTION_REASON_REQUIRED' });
    expect((await judge(lot.lotId, 'ACCEPTED', { reinspectionReasonCode: 'REMEASURE' }).expect(201)).body)
      .toMatchObject({ round: 2, lotStatusCode: 'NORMAL' });
    const [made, ...rest] = await requestsOf(lot.lotId);
    expect(rest).toEqual([]);
    expect(made.inspection_result.map((row) => row.overall_judgment_code)).toEqual(['HELD', 'ACCEPTED']);
    expect(made.inspection_result[1].previous_result_id).toBe(made.inspection_result[0].inspection_result_id);
  });

  it('같은 LOT 을 동시에 저장해도 의뢰는 하나고 회차가 이어진다 · 같은 멱등 키는 한 번만 남는다', async () => {
    const lot = await makeLot();
    const responses = await Promise.all([judge(lot.lotId, 'ACCEPTED'), judge(lot.lotId, 'ACCEPTED'), judge(lot.lotId, 'ACCEPTED')]);
    expect(responses.map((response) => response.status)).toEqual([201, 201, 201]);
    const key = randomUUID();
    const first = await judge(lot.lotId, 'ACCEPTED', {}, key).expect(201);
    expect((await judge(lot.lotId, 'ACCEPTED', {}, key).expect(201)).body).toEqual(first.body);

    const requests = await requestsOf(lot.lotId);
    expect(requests).toHaveLength(1);
    expect(requests[0].inspection_result.map((row) => row.inspection_round)).toEqual([1, 2, 3, 4]);
  });

  it('다른 검사기준의 항목은 400 · 다른 공장 LOT 은 401 · 이 의뢰에는 일반 검사 결과를 더할 수 없다', async () => {
    const lot = await makeLot();
    const foreign = await f.lot({ balances: [], plant: f.ids.plant2 });

    await judge(lot.lotId, 'ACCEPTED', {
      measurements: [{ inspectionItemSpecId: otherSpecId, sampleNo: 1, booleanValue: true, judgmentCode: 'ACCEPTED', measuredAt: INSPECTED_AT }],
    }).expect(400);
    await judge(foreign.lotId, 'ACCEPTED').expect(401);
    const { body } = await judge(lot.lotId, 'ACCEPTED').expect(201);
    expect((await f.oqcResult(body.inspectionRequestId, {
      overallJudgmentCode: 'ACCEPTED', statusCode: 'CONFIRMED', previousResultId: body.inspectionResultId, inspectedQty: 1, acceptedQty: 1,
    } as never).expect(409)).body.code).toBe('INVALID_STATE');
  });

  /* 사용자 결정 2026-12-17 — 바로 확정이라 결과 `:confirm` 과 같은 XRF 규칙(원소가 다 차야 함 · 불합격 부위의 합격 판정은 사유). */
  it('XRF — 원소가 다 차지 않으면 400 · 불합격 부위가 있는데 합격이면 사유가 필요하고 비고 맨 앞에 남는다', async () => {
    const version = await prisma.inspection_item_spec.findUniqueOrThrow({ where: { inspection_item_spec_id: specId }, select: { inspection_plan_version_id: true } });
    const material = await prisma.xrf_material.create({
      data: { material_code: `${f.run}-XRF`, material_name: f.run, xrf_material_limit: { create: [{ element_code: 'Pb', upper_limit_ppm: 100 }] } },
    });
    const part = await prisma.inspection_item_spec.create({ data: {
      inspection_plan_version_id: version.inspection_plan_version_id, sequence_no: 2, inspection_item_code: 'X', inspection_item_name: '부위',
      data_type_code: 'XRF', xrf_material_id: material.xrf_material_id,
    } });
    const xrf = (elements: object[]) => ({ measurements: [
      { inspectionItemSpecId: Number(part.inspection_item_spec_id), sampleNo: 1, judgmentCode: 'ACCEPTED', measuredAt: INSPECTED_AT, xrf: { elements } },
    ] });
    const lot = await makeLot();

    const incomplete = await judge(lot.lotId, 'ACCEPTED', xrf([])).expect(400);
    expect(incomplete.body.errors).toEqual([expect.objectContaining({ scope: 'screen', code: 'REQUIRED' })]);
    const noReason = await judge(lot.lotId, 'ACCEPTED', xrf([{ elementCode: 'Pb', contentPpm: 150 }])).expect(400);
    expect(noReason.body.errors).toEqual([expect.objectContaining({ field: 'judgmentChangeReason', code: 'REQUIRED' })]);
    expect(await requestsOf(lot.lotId)).toEqual([]);

    await judge(lot.lotId, 'ACCEPTED', { ...xrf([{ elementCode: 'Pb', contentPpm: 150 }]), judgmentChangeReason: '고객 특채', remarks: '현장' }).expect(201);
    const [made] = await requestsOf(lot.lotId);
    expect(made.inspection_result[0].remarks).toBe('[판정 변경 사유] 고객 특채\n현장');
  });

  it('대시보드 OQC 집계에 LOT 의 공장으로 든다', async () => {
    const accepted = async () => (await f.asSession(f.http().get('/api/app/dashboard-summary')
      .query({ plantId: f.ids.plant.toString(), baseDate: '2026-12-16' })).expect(200)).body.quality.oqc.monthLots.accepted as number;
    const before = await accepted();
    await judge((await makeLot()).lotId, 'ACCEPTED').expect(201);

    expect(await accepted()).toBe(before + 1);
  });
});
