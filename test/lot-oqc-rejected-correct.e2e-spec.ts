/**
 * OQC 와 실적 등록·정정·취소 — 불합격 LOT 의 수량은 재작업 뒤 다시 합격하거나 정상으로 처리되기 전까지 바꾸지 않고,
 * 합격한 LOT 의 수량은 늘리지 않으며, 완료가 풀린 LOT 의 판정 전 의뢰는 거둔다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { liveAllocatedQty } from '../src/core/lot';
import { PrismaService } from '../src/prisma/prisma.service';
import { SS_PREFIX, ShipmentSimplifiedFixture } from './support/shipment-simplified-fixture';
import { ensureSystemProcess } from './support/system-process';

const REJECTED_MESSAGE = 'OQC 불합격 LOT은 실적 수량을 고칠 수 없습니다. 재작업 뒤 다시 합격하거나 정상으로 처리된 다음 고쳐 주세요.';
const REJECTED_ADD_MESSAGE = 'OQC 불합격 LOT 에는 실적을 더 담을 수 없습니다. 다른 생산 LOT 에 담아 주세요.';
const PASSED_MESSAGE =
  'OQC 에 합격한 LOT 은 수량을 늘릴 수 없습니다. 다른 생산 LOT 에 담거나, OQC 를 보류로 다시 판정한 뒤 늘리고 다시 검사하세요.';
const QTY = 100;

describe('OQC 와 실적 정정·취소 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let f: ShipmentSimplifiedFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    f = new ShipmentSimplifiedFixture(app, prisma);
    await f.setup();
    await ensureSystemProcess(prisma, f.ids.plant, 'OQC');
    const role = await prisma.role.findUniqueOrThrow({ where: { role_code: `${SS_PREFIX}-ROLE` } });
    await prisma.role_permission.createMany({ data: ['P-02-04', 'P-02-06'].map((permission_code) => ({ role_id: role.role_id, permission_code })), skipDuplicates: true });
    await prisma.inspection_plan.create({ data: {
      inspection_plan_code: `${f.run}-OQC`, inspection_plan_name: 'OQC', inspection_type_code: 'OQC', item_id: f.ids.itemA,
      inspection_plan_version: { create: { plan_version: 1, sampling_method_code: 'FULL', effective_from: new Date('2026-01-01T00:00:00.000Z'), status_code: 'CONFIRMED' } },
    } });
    await prisma.item_oqc_setting.create({ data: { plant_id: f.ids.plant, item_id: f.ids.itemA, enabled: true } });
  }, 120_000);

  afterAll(async () => {
    await prisma.inspection_plan.updateMany({ where: { inspection_plan_code: { startsWith: `${f.run}-` } }, data: { is_active: false } });
    await prisma.item_oqc_setting.deleteMany({ where: { plant_id: f.ids.plant } });
    await app.close();
  });

  const post = (path: string, body: object, version?: number) => {
    const call = f.asSession(f.http().post(`/api/${path}`).set('Idempotency-Key', randomUUID()).set('X-Worker-No', f.pop.workerNo));
    return (version === undefined ? call : call.set('If-Match', String(version))).send(body);
  };
  const correct = (resultId: number, body: object) => post(`production/production-results/${resultId}:correct`, { reasonCode: 'MISENTRY', ...body });
  const add = (lotId: number, goodQty: number) => post('production/production-results', {
    workOrderId: Number(f.ids.workOrder), uomId: Number(f.ids.uom), resultSourceCode: 'MANUAL', occurredAt: '2026-12-21T06:00:00.000Z', goodQty,
    lotAllocations: [{ lotId, allocatedQty: goodQty }],
  });
  const allocated = async (lotId: number) => Number((await liveAllocatedQty(prisma, [BigInt(lotId)])).get(BigInt(lotId)));
  const cancel = (resultId: number) => post(`production/production-results/${resultId}:cancel`, { reasonCode: 'MISENTRY' });
  const judge = (lotId: number, overallJudgmentCode: string) => f.asTerminal(f.http().post('/api/quality/lot-oqc-inspections').set('Idempotency-Key', randomUUID()), f.pop)
    .send({ lotId, overallJudgmentCode, inspectedAt: '2026-12-17T03:00:00.000Z', reinspectionReasonCode: 'REMEASURE' });
  const complete = (lotId: number) => f.asTerminal(f.http().post(`/api/trace/lots/${lotId}:complete`).set('Idempotency-Key', randomUUID())
    .send({ businessDate: '2026-12-21', occurredAt: '2026-12-21T05:00:00.000Z' }), f.pop);
  const requests = async (lotId: number) => (await prisma.inspection_request.findMany({
    where: { lot_id: BigInt(lotId), inspection_type_code: 'OQC' }, orderBy: { inspection_request_id: 'asc' },
  })).map((row) => row.status_code);
  const lotStatus = async (lotId: number) => (await prisma.lot.findUniqueOrThrow({ where: { lot_id: BigInt(lotId) } })).status_code;

  /** 라인에서 나온 생산 LOT — 실적 100 개가 배분돼 있고 아직 입고하지 않았다. */
  async function produced() {
    const lot = await f.lot({ balances: [] });
    await prisma.lot.update({ where: { lot_id: BigInt(lot.lotId) }, data: { lot_type_code: 'PRODUCTION', initial_qty: QTY, source_type_code: 'WORK_ORDER', source_id: f.ids.workOrder } });
    const worker = await prisma.worker.findFirstOrThrow({ where: { worker_no: f.pop.workerNo } });
    const key = `${f.run}-RJ-${lot.lotId}`;
    const result = await prisma.production_result.create({ data: {
      // 정정·취소가 마지막 순번 + 1 을 쓴다 — LOT 마다 사이를 비워 둔다.
      production_result_no: key, work_order_id: f.ids.workOrder, result_sequence: lot.lotId * 1000, good_qty: QTY, uom_id: f.ids.uom,
      result_source_code: 'MANUAL', occurred_at: new Date(), worker_id: worker.worker_id, status_code: 'CONFIRMED', idempotency_key: key,
      production_result_lot_allocation: { create: { lot_id: BigInt(lot.lotId), allocated_qty: QTY, uom_id: f.ids.uom } },
    } });
    return { lotId: lot.lotId, resultId: Number(result.production_result_id) };
  }
  async function rejected() {
    const made = await produced();
    await complete(made.lotId).expect(200);
    await judge(made.lotId, 'REJECTED').expect(201);
    expect(await lotStatus(made.lotId)).toBe('DEFECTIVE');
    return made;
  }
  const nonconformance = (lotId: number) => prisma.nonconformance.findFirstOrThrow({ where: { nonconformance_lot: { some: { lot_id: BigInt(lotId) } } } });
  async function decide(lotId: number, dispositionTypeCode: string) {
    const nc = await nonconformance(lotId);
    await post(`quality/nonconformances/${nc.nonconformance_id}/disposition-decisions`, { dispositionTypeCode, decisionQty: QTY, uomId: Number(f.ids.uom), reason: dispositionTypeCode }, nc.version_no).expect(201);
  }

  it('불합격 LOT 의 실적 수량은 정정도 취소도 400 이고, 양품이 그대로인 정정은 받는다', async () => {
    const { lotId, resultId } = await rejected();

    for (const refused of [await correct(resultId, { goodQty: 90 }), await cancel(resultId)]) {
      expect(refused.status).toBe(400);
      expect(refused.body.errors).toEqual([{ scope: 'screen', code: 'STATE_LOCKED', message: REJECTED_MESSAGE }]);
    }
    await decide(lotId, 'REWORK');
    expect(await lotStatus(lotId)).toBe('INSPECTION_PENDING');
    expect((await correct(resultId, { goodQty: 90 })).body.errors[0].message).toBe(REJECTED_MESSAGE);
    await correct(resultId, { reasonCode: 'OTHER', note: '메모만 고침' }).expect(201);
  });

  it('재작업 뒤 다시 합격한 LOT 은 정정한다', async () => {
    const { lotId, resultId } = await rejected();
    await decide(lotId, 'REWORK');
    const nc = await nonconformance(lotId);
    const { body: rework } = await post(`quality/nonconformances/${nc.nonconformance_id}:issue-rework-work-order`, { routingOperationId: Number(f.ids.routingOperation), orderQty: QTY }, nc.version_no).expect(201);
    await prisma.work_order.update({ where: { work_order_id: BigInt(rework.workOrderId) }, data: { status_code: 'RELEASED' } });
    await post('production/production-results', {
      workOrderId: rework.workOrderId, uomId: Number(f.ids.uom), resultSourceCode: 'MANUAL', occurredAt: '2026-12-22T04:00:00.000Z', goodQty: QTY,
    }).expect(201);
    await judge(lotId, 'ACCEPTED').expect(201);

    await correct(resultId, { goodQty: 90 }).expect(201);
  });

  it('정상으로 처리한 LOT 은 정정한다', async () => {
    const { lotId, resultId } = await rejected();
    await decide(lotId, 'NORMAL');
    expect(await lotStatus(lotId)).toBe('NORMAL');

    await correct(resultId, { goodQty: 90 }).expect(201);
  });

  it('합격한 LOT 에는 실적을 더 담지도 늘려 정정하지도 못하고, 줄이는 정정만 받는다', async () => {
    const { lotId, resultId } = await produced();
    await complete(lotId).expect(200);
    await judge(lotId, 'ACCEPTED').expect(201);

    for (const refused of [await add(lotId, 20), await correct(resultId, { goodQty: 120 })]) {
      expect(refused.status).toBe(400);
      expect(refused.body.errors).toEqual([{ scope: 'screen', code: 'STATE_LOCKED', message: PASSED_MESSAGE }]);
    }
    expect(await allocated(lotId)).toBe(QTY);
    await correct(resultId, { goodQty: 90 }).expect(201);
    expect(await allocated(lotId)).toBe(90);
  });

  it('OQC 를 보류로 다시 판정하면 실적을 더 담고, 다시 합격할 때까지 검사 대기다', async () => {
    const { lotId, resultId } = await produced();
    await prisma.lot.update({ where: { lot_id: BigInt(lotId) }, data: { initial_qty: 200 } });
    await judge(lotId, 'ACCEPTED').expect(201);
    await judge(lotId, 'HELD').expect(201);

    await add(lotId, 20).expect(201);
    expect(await lotStatus(lotId)).toBe('INSPECTION_PENDING');
    await correct(resultId, { goodQty: 110 }).expect(201);
    expect(await lotStatus(lotId)).toBe('INSPECTION_PENDING');

    await judge(lotId, 'ACCEPTED').expect(201);
    expect(await lotStatus(lotId)).toBe('NORMAL');
    const last = await prisma.inspection_result.findFirstOrThrow({ where: { inspection_request: { lot_id: BigInt(lotId) } }, orderBy: { inspection_round: 'desc' } });
    expect(Number(last.inspected_qty)).toBe(130);
  });

  it('불합격 LOT 에는 실적을 더 담지 못하고, 정상으로 처리한 뒤에도 합격 LOT 과 같다', async () => {
    const { lotId } = await rejected();
    const refused = await add(lotId, 20);
    expect([refused.status, refused.body.errors?.[0]?.message]).toEqual([400, REJECTED_ADD_MESSAGE]);

    await decide(lotId, 'NORMAL');
    const after = await add(lotId, 20);
    expect([after.status, after.body.errors?.[0]?.message]).toEqual([400, PASSED_MESSAGE]);
  });

  it('추적 시스템 연동 W/O 의 실적은 합격한 LOT 에도 받는다', async () => {
    const { lotId } = await produced();
    await prisma.lot.update({ where: { lot_id: BigInt(lotId) }, data: { initial_qty: 200 } });
    await judge(lotId, 'ACCEPTED').expect(201);
    const { production_plan_id: planId } = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: f.ids.workOrder } });
    const plan = { where: { production_plan_id: planId as bigint } };
    await prisma.production_plan.update({ ...plan, data: { created_automatically: true } });
    try {
      await add(lotId, 20).expect(201);
    } finally {
      await prisma.production_plan.update({ ...plan, data: { created_automatically: false } });
    }
  });

  it('실적을 취소해 완료가 풀리면 판정 전 의뢰를 거두고, 다시 완료하면 새 의뢰가 하나 선다', async () => {
    const { lotId, resultId } = await produced();
    await complete(lotId).expect(200);
    expect(await requests(lotId)).toEqual(['REQUESTED']);

    const cancelled = await cancel(resultId).expect(201);
    expect(cancelled.body.cancelled).toBe(true);
    expect(await requests(lotId)).toEqual(['CANCELLED']);

    await post('production/production-results', {
      workOrderId: Number(f.ids.workOrder), uomId: Number(f.ids.uom), resultSourceCode: 'MANUAL', occurredAt: '2026-12-21T06:00:00.000Z', goodQty: QTY,
      lotAllocations: [{ lotId, allocatedQty: QTY }],
    }).expect(201);
    await complete(lotId).expect(200);
    expect(await requests(lotId)).toEqual(['CANCELLED', 'REQUESTED']);
  });

  it('판정한 의뢰는 완료가 풀려도 남는다', async () => {
    const { lotId, resultId } = await produced();
    await complete(lotId).expect(200);
    await judge(lotId, 'ACCEPTED').expect(201);

    await cancel(resultId).expect(201);

    expect(await requests(lotId)).toEqual(['COMPLETED']);
  });
});
