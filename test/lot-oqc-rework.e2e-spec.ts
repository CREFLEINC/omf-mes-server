/**
 * 재작업을 마친 LOT 의 생산 창고 OQC 재검(사용자 결정 2026-12-17) — 실적이 재작업 판정 수량을 채워야 다시 판정하고,
 * 불량창고에 있어도 판정해 합격하면 다른 창고로 옮긴다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { SS_PREFIX, ShipmentSimplifiedFixture } from './support/shipment-simplified-fixture';
import { ensureSystemProcess } from './support/system-process';
import { contractValidator } from './support/wip-lot-fixture';

describe('재작업 뒤 생산 창고 OQC 재검 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let f: ShipmentSimplifiedFixture;
  const validate = contractValidator('quality-03품질.json', 'GET /quality/lot-oqc-inspections:lookup');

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
    await prisma.role_permission.createMany({ data: [{ role_id: role.role_id, permission_code: 'P-02-04' }, { role_id: role.role_id, permission_code: 'W-02-06' }], skipDuplicates: true });
    const plan = await prisma.inspection_plan.create({ data: {
      inspection_plan_code: `${f.run}-RWK`, inspection_plan_name: '선검사', inspection_type_code: 'OQC', item_id: f.ids.itemA,
    } });
    await prisma.inspection_plan_version.create({ data: {
      inspection_plan_id: plan.inspection_plan_id, plan_version: 1, sampling_method_code: 'FULL', status_code: 'CONFIRMED',
      effective_from: new Date('2026-01-01T00:00:00.000Z'),
    } });
  }, 120_000);

  afterAll(async () => {
    await prisma.inspection_plan.updateMany({ where: { inspection_plan_code: { startsWith: `${f.run}-` } }, data: { is_active: false } });
    await app.close();
  });

  async function makeLot(warehouse: 'wh1' | 'defect' = 'wh1') {
    const lot = await f.lot({ balances: [{ warehouse, qty: 25 }] });
    await prisma.lot.update({ where: { lot_id: BigInt(lot.lotId) }, data: { lot_type_code: 'PRODUCTION' } });
    return lot;
  }
  const judge = (lotId: number, overallJudgmentCode: string) =>
    f.asTerminal(f.http().post('/api/quality/lot-oqc-inspections').set('Idempotency-Key', randomUUID()), f.pop)
      .send({ lotId, overallJudgmentCode, inspectedAt: '2026-12-17T03:00:00.000Z', reinspectionReasonCode: 'REMEASURE' });
  async function look(lotNo: string) {
    const { body } = await f.asTerminal(f.http().get('/api/quality/lot-oqc-inspections:lookup').query({ lotNo }), f.pop).expect(200);
    expect(validate(body)).toBe(true);
    return body as { blockedCode: string | null; stocks: { warehouseId: number; qty: number }[] };
  }
  const nonconformancesOf = (lotId: number) => prisma.nonconformance.findMany({
    where: { nonconformance_lot: { some: { lot_id: BigInt(lotId) } } }, orderBy: { nonconformance_id: 'desc' },
  });
  const post = (path: string, body: object, version?: number) => {
    const call = f.asSession(f.http().post(`/api/${path}`).set('Idempotency-Key', randomUUID()).set('X-Worker-No', f.pop.workerNo));
    return (version === undefined ? call : call.set('If-Match', String(version))).send(body);
  };

  async function decide(lotId: number, dispositionTypeCode: string, decisionQty: number): Promise<bigint> {
    const [nc] = await nonconformancesOf(lotId);
    await post(`quality/nonconformances/${nc.nonconformance_id}/disposition-decisions`, {
      dispositionTypeCode, decisionQty, uomId: Number(f.ids.uom), reason: '재작업 시험',
    }, nc.version_no).expect(201);
    return nc.nonconformance_id;
  }
  /** 재작업 W/O 발행 → 배포된 상태. 배포 자체는 `rework-keeps-lot.e2e-spec.ts` 가 본다. */
  async function issue(lotId: number, orderQty: number): Promise<number> {
    const [nc] = await nonconformancesOf(lotId);
    const { body } = await post(`quality/nonconformances/${nc.nonconformance_id}:issue-rework-work-order`, {
      routingOperationId: Number(f.ids.routingOperation), orderQty,
    }, nc.version_no).expect(201);
    await prisma.work_order.update({ where: { work_order_id: BigInt(body.workOrderId) }, data: { status_code: 'RELEASED' } });
    return body.workOrderId as number;
  }
  async function record(workOrderId: number, quantities: object): Promise<number> {
    const { body } = await post('production/production-results', {
      workOrderId, uomId: Number(f.ids.uom), resultSourceCode: 'MANUAL', occurredAt: '2026-12-17T04:00:00.000Z', ...quantities,
    }).expect(201);
    return body.productionResultId as number;
  }
  const moveOut = (lotId: number) => f.asTerminal(f.http().post('/api/logistics/stock-transfers').set('Idempotency-Key', randomUUID()), f.pda).send({
    transferTypeCode: 'NORMAL', fromBusinessUnitId: Number(f.ids.unit), toBusinessUnitId: Number(f.ids.unit),
    fromWarehouseId: Number(f.ids.defect), toWarehouseId: Number(f.ids.wh2), businessDate: '2026-12-17', occurredAt: '2026-12-17T05:00:00.000Z',
    lines: [{
      itemId: Number(f.ids.itemA), lotId, requestedQty: 25, uomId: Number(f.ids.uom),
      fromLocationId: Number(f.ids.locDefect), toLocationId: Number(f.ids.loc2),
    }],
  });

  /** 불합격해 불량창고로 옮겨진 LOT. */
  async function rejectedInDefect() {
    const lot = await makeLot();
    await judge(lot.lotId, 'REJECTED').expect(201);
    await prisma.inventory_balance.updateMany({
      where: { lot_id: BigInt(lot.lotId) }, data: { warehouse_id: f.ids.defect, location_id: f.ids.locDefect },
    });
    return lot;
  }

  it('실적이 재작업 수량을 채울 때까지 REWORK_NOT_DONE · 채우면 불량창고에서 판정하고, 합격하면 옮길 수 있다', async () => {
    const lot = await rejectedInDefect();
    await decide(lot.lotId, 'REWORK', 25);
    expect((await look(lot.lotNo)).blockedCode).toBe('REWORK_NOT_DONE');
    const workOrderId = await issue(lot.lotId, 25);
    await record(workOrderId, { goodQty: 24 });

    expect((await look(lot.lotNo)).blockedCode).toBe('REWORK_NOT_DONE');
    const refused = await judge(lot.lotId, 'ACCEPTED').expect(409);
    expect([refused.body.code, refused.body.message]).toEqual(['REWORK_NOT_DONE', expect.stringContaining('재작업을 마친 뒤')]);
    expect((await moveOut(lot.lotId).expect(409)).body.code).toBe('LOT_OQC_NOT_PASSED');

    await record(workOrderId, { scrapQty: 1 });
    expect(await look(lot.lotNo)).toMatchObject({ blockedCode: null, stocks: [{ warehouseId: Number(f.ids.defect), qty: 25 }] });
    expect((await judge(lot.lotId, 'ACCEPTED').expect(201)).body).toMatchObject({ round: 2, lotStatusCode: 'NORMAL' });
    await moveOut(lot.lotId).expect(201);
  });

  it('재작업 W/O 를 나눠 발행하면 모두 채워야 하고, 처분이 남아 있으면 아직이다', async () => {
    const lot = await rejectedInDefect();
    await decide(lot.lotId, 'REWORK', 15);
    await record(await issue(lot.lotId, 15), { goodQty: 15 });
    expect((await look(lot.lotNo)).blockedCode).toBe('REWORK_NOT_DONE');

    await decide(lot.lotId, 'REWORK', 10);
    expect((await look(lot.lotNo)).blockedCode).toBe('REWORK_NOT_DONE');
    await record(await issue(lot.lotId, 10), { goodQty: 10 });
    expect((await look(lot.lotNo)).blockedCode).toBeNull();
  });

  it('실적을 줄여 정정하면 다시 막힌다', async () => {
    const lot = await rejectedInDefect();
    await decide(lot.lotId, 'REWORK', 25);
    const resultId = await record(await issue(lot.lotId, 25), { goodQty: 25 });

    await post(`production/production-results/${resultId}:correct`, { reasonCode: 'ACTUAL_QTY_DIFF', goodQty: 20 }).expect(201);

    expect((await look(lot.lotNo)).blockedCode).toBe('REWORK_NOT_DONE');
  });

  it('재검에서 다시 불합격이면 새 부적합이 서고, 새 재작업을 마쳐야 다시 판정한다', async () => {
    const lot = await rejectedInDefect();
    const first = await decide(lot.lotId, 'REWORK', 25);
    await record(await issue(lot.lotId, 25), { goodQty: 25 });

    const again = await judge(lot.lotId, 'REJECTED').expect(201);

    expect(again.body).toMatchObject({ lotStatusCode: 'DEFECTIVE', nonconformanceNo: expect.any(String) });
    expect((await look(lot.lotNo)).blockedCode).toBe('LOT_DEFECTIVE');
    expect(await decide(lot.lotId, 'REWORK', 25)).not.toBe(first);
    expect((await look(lot.lotNo)).blockedCode).toBe('REWORK_NOT_DONE');
    await record(await issue(lot.lotId, 25), { goodQty: 25 });
    expect((await look(lot.lotNo)).blockedCode).toBeNull();
  });

  it('재검에서 보류하면 불량창고에서 다시 판정할 수 있다', async () => {
    const lot = await rejectedInDefect();
    await decide(lot.lotId, 'REWORK', 25);
    await record(await issue(lot.lotId, 25), { goodQty: 25 });
    await judge(lot.lotId, 'HELD').expect(201);

    expect((await look(lot.lotNo)).blockedCode).toBeNull();
    expect((await judge(lot.lotId, 'ACCEPTED').expect(201)).body.round).toBe(3);
  });

  it('재검에서 합격한 뒤 다른 까닭으로 검사 대기가 된 LOT 은 지난 재작업으로 풀리지 않는다', async () => {
    const lot = await rejectedInDefect();
    await decide(lot.lotId, 'REWORK', 25);
    await record(await issue(lot.lotId, 25), { goodQty: 25 });
    await judge(lot.lotId, 'ACCEPTED').expect(201);
    await prisma.lot.update({ where: { lot_id: BigInt(lot.lotId) }, data: { status_code: 'INSPECTION_PENDING' } });

    expect((await look(lot.lotNo)).blockedCode).toBe('PQC_PENDING');
  });

  it('재작업 W/O 를 취소하면 손보지 않은 수량만 다시 발행하고, 그것까지 채우면 판정한다', async () => {
    const lot = await rejectedInDefect();
    const nonconformanceId = await decide(lot.lotId, 'REWORK', 25);
    const workOrderId = await issue(lot.lotId, 25);
    await record(workOrderId, { goodQty: 20 });
    const { version_no: version } = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: BigInt(workOrderId) } });
    await post(`production/work-orders/${workOrderId}:cancel`, { reasonCode: 'PLAN_CHANGE' }, version).expect(200);

    const [nc] = await nonconformancesOf(lot.lotId);
    const refused = await post(`quality/nonconformances/${nonconformanceId}:issue-rework-work-order`, {
      routingOperationId: Number(f.ids.routingOperation), orderQty: 6,
    }, nc.version_no).expect(409);
    expect(refused.body.code).toBe('DISPOSITION_QTY_EXCEEDED');
    const again = await issue(lot.lotId, 5);
    expect((await look(lot.lotNo)).blockedCode).toBe('REWORK_NOT_DONE');
    await record(again, { goodQty: 5 });
    expect((await look(lot.lotNo)).blockedCode).toBeNull();
  });

  it('출하검사 불합격으로 교체된 LOT 도 — 미리 합격했더라도 — 재작업을 마치면 판정한다', async () => {
    const made = await f.request([{ allocated: 25 }]);
    const lot = await makeLot();
    await judge(lot.lotId, 'ACCEPTED').expect(201);
    await f.pickLot(made, 0, { lotId: lot.lotId }).expect(200);
    await f.oqcResult(made.oqcRequestIds.A, { matchedLotIds: [lot.lotId], overallJudgmentCode: 'REJECTED' }).expect(201);
    const [picked] = await f.lotsOf(made);
    await f.replaceLot(picked.shipmentRequestLotId).expect(200);
    await decide(lot.lotId, 'REWORK', 25);
    const workOrderId = await issue(lot.lotId, 25);
    expect((await look(lot.lotNo)).blockedCode).toBe('REWORK_NOT_DONE');

    await record(workOrderId, { goodQty: 25 });

    expect((await look(lot.lotNo)).blockedCode).toBeNull();
    expect((await judge(lot.lotId, 'ACCEPTED').expect(201)).body.lotStatusCode).toBe('NORMAL');
  });
});
