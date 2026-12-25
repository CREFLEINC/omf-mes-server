/**
 * 재작업을 마친 LOT 의 생산 창고 OQC 재검(사용자 결정 2026-12-17) — 실적이 재작업 판정 수량을 채워야 다시 판정하고,
 * 불량창고에 있어도 판정해 합격하면 다른 창고로 옮긴다. 못 고친 수량은 새 불량 LOT 으로 나뉜다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { productionLotLabelQty } from '../src/app/document-issue/production-lot-label-qty';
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
    await prisma.lot.update({ where: { lot_id: BigInt(lot.lotId) }, data: { lot_type_code: 'PRODUCTION', initial_qty: 25 } });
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
  const send = (workOrderId: number, quantities: object) => post('production/production-results', {
    workOrderId, uomId: Number(f.ids.uom), resultSourceCode: 'MANUAL', occurredAt: '2026-12-17T04:00:00.000Z', ...quantities,
  });
  const record = async (workOrderId: number, quantities: object): Promise<number> =>
    (await send(workOrderId, quantities).expect(201)).body.productionResultId as number;
  const correct = (resultId: number, body: object) => post(`production/production-results/${resultId}:correct`, { reasonCode: 'ACTUAL_QTY_DIFF', ...body });
  const stockOf = async (lotId: number) => (await prisma.inventory_balance.findMany({
    where: { lot_id: BigInt(lotId), on_hand_qty: { gt: 0 } }, orderBy: { inventory_balance_id: 'asc' },
  })).map((row) => [row.location_id, Number(row.on_hand_qty)]);
  const lotStatus = async (lotId: number) => (await prisma.lot.findUniqueOrThrow({ where: { lot_id: BigInt(lotId) } })).status_code;
  /** 불합격해 불량창고에서 25 개 재작업 중인 LOT. */
  async function inRework() {
    const lot = await rejectedInDefect();
    await decide(lot.lotId, 'REWORK', 25);
    return { lot, workOrderId: await issue(lot.lotId, 25) };
  }
  const moveOut = (lotId: number, from: 'defect' | 'rework' = 'defect', to: 'wh2' | 'defect' = 'wh2') => f.asTerminal(f.http().post('/api/logistics/stock-transfers').set('Idempotency-Key', randomUUID()), f.pda).send({
    transferTypeCode: 'NORMAL', fromBusinessUnitId: Number(f.ids.unit), toBusinessUnitId: Number(f.ids.unit),
    fromWarehouseId: Number(f.ids[from]), toWarehouseId: Number(f.ids[to]), businessDate: '2026-12-17', occurredAt: '2026-12-17T05:00:00.000Z',
    lines: [{
      itemId: Number(f.ids.itemA), lotId, requestedQty: 25, uomId: Number(f.ids.uom),
      fromLocationId: Number(from === 'defect' ? f.ids.locDefect : f.ids.locRework), toLocationId: Number(to === 'defect' ? f.ids.locDefect : f.ids.loc2),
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

    await record(workOrderId, { goodQty: 1 });
    expect(await look(lot.lotNo)).toMatchObject({ blockedCode: null, stocks: [{ warehouseId: Number(f.ids.defect), qty: 25 }] });
    expect((await judge(lot.lotId, 'ACCEPTED').expect(201)).body).toMatchObject({ round: 2, lotStatusCode: 'NORMAL' });
    await moveOut(lot.lotId).expect(201);
  });

  it('재작업창고로 옮긴 LOT 도 재작업을 마치면 거기서 판정하고, 합격해야 제품 창고로 옮긴다 (omf-all-around#523)', async () => {
    const lot = await makeLot();
    await judge(lot.lotId, 'REJECTED').expect(201);
    await prisma.inventory_balance.updateMany({
      where: { lot_id: BigInt(lot.lotId) }, data: { warehouse_id: f.ids.rework, location_id: f.ids.locRework },
    });
    await decide(lot.lotId, 'REWORK', 25);
    const workOrderId = await issue(lot.lotId, 25);
    expect((await moveOut(lot.lotId, 'rework').expect(409)).body.code).toBe('LOT_OQC_NOT_PASSED');
    await record(workOrderId, { goodQty: 25 });

    expect(await look(lot.lotNo)).toMatchObject({ blockedCode: null, stocks: [{ warehouseId: Number(f.ids.rework), qty: 25 }] });
    expect((await moveOut(lot.lotId, 'rework').expect(409)).body.code).toBe('LOT_OQC_NOT_PASSED');
    await judge(lot.lotId, 'ACCEPTED').expect(201);
    await moveOut(lot.lotId, 'rework').expect(201);
  });

  it('재작업창고에서 재검해 다시 불합격이면 제품 창고로는 못 가고 불량창고로 옮긴다 (omf-all-around#523)', async () => {
    const lot = await makeLot();
    await judge(lot.lotId, 'REJECTED').expect(201);
    await prisma.inventory_balance.updateMany({
      where: { lot_id: BigInt(lot.lotId) }, data: { warehouse_id: f.ids.rework, location_id: f.ids.locRework },
    });
    await decide(lot.lotId, 'REWORK', 25);
    await record(await issue(lot.lotId, 25), { goodQty: 25 });
    expect((await judge(lot.lotId, 'REJECTED').expect(201)).body).toMatchObject({ round: 2, lotStatusCode: 'DEFECTIVE' });

    expect((await moveOut(lot.lotId, 'rework').expect(409)).body.code).toBe('LOT_OQC_NOT_PASSED');
    await moveOut(lot.lotId, 'rework', 'defect').expect(201);
    expect(await stockOf(lot.lotId)).toEqual([[f.ids.locDefect, 25]]);
  });

  /** 불합격한 뒤 재작업창고에 도착한 LOT(처분 전). */
  async function rejectedInRework() {
    const lot = await makeLot();
    await judge(lot.lotId, 'REJECTED').expect(201);
    await prisma.inventory_balance.updateMany({
      where: { lot_id: BigInt(lot.lotId) }, data: { warehouse_id: f.ids.rework, location_id: f.ids.locRework },
    });
    return lot;
  }
  /** 관리웹이 보는 의뢰의 판정과 막힌 이유 — 목록 줄 · 상세. */
  async function requestOf(lotId: number) {
    const list = await f.asSession(f.http().get('/api/quality/inspection-requests').query({ inspectionTypeCode: 'OQC', lotId })).expect(200);
    const row = list.body.items[0];
    const detail = await f.asSession(f.http().get(`/api/quality/inspection-requests/${row.inspectionRequestId}`)).expect(200);
    return { list: row.lotOqcJudgmentCode, detail: detail.body.lotOqcJudgmentCode, blocked: detail.body.lotOqcBlockedCode };
  }

  it('재작업창고에 도착한 불합격 LOT 은 처분 없이 바로 재검하고, 합격하면 이전 부적합을 닫고 제품 창고로 옮긴다 (omf-all-around#528)', async () => {
    const lot = await rejectedInRework();
    expect(await look(lot.lotNo)).toMatchObject({ blockedCode: null, stocks: [{ warehouseId: Number(f.ids.rework), qty: 25 }] });
    expect(await requestOf(lot.lotId)).toEqual({ list: 'REJECTED', detail: 'REJECTED', blocked: undefined });
    expect((await moveOut(lot.lotId, 'rework').expect(409)).body.code).toBe('LOT_OQC_NOT_PASSED');

    expect((await judge(lot.lotId, 'ACCEPTED').expect(201)).body).toMatchObject({ round: 2, lotStatusCode: 'NORMAL', nonconformanceNo: null });

    const ncs = await nonconformancesOf(lot.lotId);
    expect(ncs).toHaveLength(1);
    expect(ncs[0]).toMatchObject({ status_code: 'DECIDED', closed_at: expect.any(Date), action_description: expect.stringContaining('재작업') });
    expect((await requestOf(lot.lotId)).list).toBe('ACCEPTED');
    await moveOut(lot.lotId, 'rework').expect(201);
  });

  it('바로 재검해 다시 불합격이면 새 부적합을 만들고 불량창고로만 옮긴다 (omf-all-around#528)', async () => {
    const lot = await rejectedInRework();
    const { body } = await judge(lot.lotId, 'REJECTED').expect(201);
    expect(body).toMatchObject({ round: 2, lotStatusCode: 'DEFECTIVE', nonconformanceNo: expect.any(String) });
    const [opened, closed] = await nonconformancesOf(lot.lotId);
    expect(opened).toMatchObject({ nonconformance_no: body.nonconformanceNo, status_code: 'PENDING_DECISION', closed_at: null });
    expect(closed.status_code).toBe('DECIDED');
    expect((await moveOut(lot.lotId, 'rework').expect(409)).body.code).toBe('LOT_OQC_NOT_PASSED');
    await moveOut(lot.lotId, 'rework', 'defect').expect(201);
  });

  it('불합격 LOT 이 제품 창고 · 불량창고에 있거나 일부만 재작업창고에 있거나 이동 중이면 재검하지 못한다 (omf-all-around#528)', async () => {
    const product = await makeLot();
    await judge(product.lotId, 'REJECTED').expect(201);
    expect((await look(product.lotNo)).blockedCode).toBe('LOT_DEFECTIVE');
    expect(await requestOf(product.lotId)).toEqual({ list: 'REJECTED', detail: 'REJECTED', blocked: 'LOT_DEFECTIVE' });
    expect((await judge(product.lotId, 'ACCEPTED').expect(409)).body.code).toBe('LOT_DEFECTIVE');
    expect((await look((await rejectedInDefect()).lotNo)).blockedCode).toBe('LOT_DEFECTIVE');

    const moving = await rejectedInRework();
    await prisma.inventory_balance.updateMany({ where: { lot_id: BigInt(moving.lotId) }, data: { inventory_status_code: 'IN_TRANSIT' } });
    expect((await look(moving.lotNo)).blockedCode).toBe('LOT_DEFECTIVE');

    const split = await f.lot({ balances: [{ warehouse: 'wh1', qty: 10 }, { warehouse: 'defect', qty: 15 }] });
    await prisma.lot.update({ where: { lot_id: BigInt(split.lotId) }, data: { lot_type_code: 'PRODUCTION', initial_qty: 25 } });
    await judge(split.lotId, 'REJECTED').expect(201);
    await prisma.inventory_balance.updateMany({
      where: { lot_id: BigInt(split.lotId), warehouse_id: f.ids.wh1 }, data: { warehouse_id: f.ids.rework, location_id: f.ids.locRework },
    });
    expect((await look(split.lotNo)).blockedCode).toBe('LOT_DEFECTIVE');
  });

  it('폐기로 처분한 LOT 은 재작업창고에 있어도 재검하지 못한다 (omf-all-around#528)', async () => {
    const lot = await rejectedInRework();
    await decide(lot.lotId, 'SCRAP', 25);
    expect((await look(lot.lotNo)).blockedCode).toBe('LOT_DEFECTIVE');
  });

  it('보류 LOT 은 재작업창고에서 재검하고, 거기서 불합격해도 다시 재검한다 (omf-all-around#528)', async () => {
    const lot = await makeLot();
    await judge(lot.lotId, 'HELD').expect(201);
    await prisma.inventory_balance.updateMany({
      where: { lot_id: BigInt(lot.lotId) }, data: { warehouse_id: f.ids.rework, location_id: f.ids.locRework },
    });

    expect((await requestOf(lot.lotId)).blocked).toBeUndefined();
    expect((await judge(lot.lotId, 'REJECTED').expect(201)).body).toMatchObject({ round: 2, lotStatusCode: 'DEFECTIVE' });
    expect((await requestOf(lot.lotId)).blocked).toBeUndefined();
    expect((await judge(lot.lotId, 'ACCEPTED').expect(201)).body).toMatchObject({ round: 3, lotStatusCode: 'NORMAL' });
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

  it('못 고친 수량(불량 · 보류 · 폐기)은 새 불량 LOT 과 처분 대기 부적합으로 나뉘고, 남은 LOT 은 검사해 합격한다', async () => {
    const { lot, workOrderId } = await inRework();
    const [source] = await nonconformancesOf(lot.lotId);

    const { body } = await send(workOrderId, { goodQty: 20, defectQty: 3, holdQty: 1, scrapQty: 1 }).expect(201);

    const split = body.reworkSplit as { lotId: number; lotNo: string; nonconformanceNo: string };
    expect(split).toEqual({ lotId: expect.any(Number), lotNo: `${lot.lotNo}-S1`, qty: 5, nonconformanceNo: expect.any(String) });
    expect([await stockOf(lot.lotId), await stockOf(split.lotId)]).toEqual([[[f.ids.locDefect, 20]], [[f.ids.locDefect, 5]]]);
    expect(await lotStatus(split.lotId)).toBe('DEFECTIVE');
    const [opened] = await nonconformancesOf(split.lotId);
    expect(opened).toMatchObject({
      nonconformance_no: split.nonconformanceNo, status_code: 'PENDING_DECISION', work_order_id: source.work_order_id, inspection_request_id: source.inspection_request_id,
    });
    expect(await productionLotLabelQty(prisma, [BigInt(lot.lotId), BigInt(split.lotId)]))
      .toEqual(new Map([[BigInt(lot.lotId), new Prisma.Decimal(20)], [BigInt(split.lotId), new Prisma.Decimal(5)]]));

    expect(await look(lot.lotNo)).toMatchObject({ blockedCode: null, stocks: [{ qty: 20 }] });
    expect((await look(split.lotNo)).blockedCode).toBe('LOT_DEFECTIVE');
    expect((await judge(lot.lotId, 'ACCEPTED').expect(201)).body.lotStatusCode).toBe('NORMAL');
    expect(await lotStatus(split.lotId)).toBe('DEFECTIVE');
  });

  it('라벨 공정이 있는 단말은 수량이 줄어든 원래 LOT 의 라벨을 다시 내고, 나눈 LOT 은 재작업으로 처분한 뒤 낸다', async () => {
    const { lot, workOrderId } = await inRework();
    const { body } = await send(workOrderId, { goodQty: 20, defectQty: 5 }).expect(201);
    const { lotId } = body.reworkSplit;
    await prisma.lot.updateMany({ where: { lot_id: { in: [BigInt(lot.lotId), BigInt(lotId)] } }, data: { lifecycle_status_code: 'ACTIVE' } });
    const print = async (targetId: number) => (await f.asTerminal(f.http().post('/api/app/document-issues').set('Idempotency-Key', randomUUID()), f.pop)
      .send({ documentTypeCode: 'PRODUCTION_LOT_LABEL', targets: [{ targetTypeCode: 'LOT', targetId }] })).status;
    const { process_id } = await prisma.routing_operation.findUniqueOrThrow({ where: { routing_operation_id: f.ids.routingOperation } });
    // 같은 단말을 쓰는 앞 스위트가 라벨 공정을 붙여 두었을 수 있다.
    await prisma.terminal_process.deleteMany({ where: { terminal_id: f.pop.terminalId } });

    expect(await print(lot.lotId)).toBe(403);
    await prisma.terminal_process.create({ data: { terminal_id: f.pop.terminalId, process_id, can_print_label: true } });
    expect([await print(lot.lotId), await print(lotId)]).toEqual([201, 422]);
    await decide(lotId, 'REWORK', 5);
    expect(await print(lotId)).toBe(201);
  });

  it('나눈 LOT 도 원래 LOT 그대로 다시 재작업해 검사한다', async () => {
    const { lot, workOrderId } = await inRework();
    const { body } = await send(workOrderId, { goodQty: 20, defectQty: 5 }).expect(201);
    const { lotId, lotNo } = body.reworkSplit;

    await decide(lotId, 'REWORK', 5);
    expect((await look(lotNo)).blockedCode).toBe('REWORK_NOT_DONE');
    const again = await send(await issue(lotId, 5), { goodQty: 5 }).expect(201);

    expect([again.body.reworkSplit, again.body.lotAllocations]).toEqual([null, []]);
    expect((await look(lotNo)).blockedCode).toBeNull();
    expect((await judge(lotId, 'ACCEPTED').expect(201)).body.lotStatusCode).toBe('NORMAL');
    expect(await stockOf(lot.lotId)).toEqual([[f.ids.locDefect, 20]]);
  });

  it('LOT 에 남은 전량을 못 고치면 나누지 않고 그 LOT 이 불량이 되어 새 부적합으로 처분을 다시 받는다', async () => {
    const { lot, workOrderId } = await inRework();
    const [first] = await nonconformancesOf(lot.lotId);
    await send(workOrderId, { defectQty: 5 }).expect(201);

    const { body } = await send(workOrderId, { defectQty: 20 }).expect(201);

    expect(body.reworkSplit).toMatchObject({ lotId: lot.lotId, lotNo: lot.lotNo, qty: 20 });
    expect(body.reworkSplit.nonconformanceNo).not.toBe(first.nonconformance_no);
    expect([await lotStatus(lot.lotId), await stockOf(lot.lotId)]).toEqual(['DEFECTIVE', [[f.ids.locDefect, 20]]]);
    expect((await look(lot.lotNo)).blockedCode).toBe('LOT_DEFECTIVE');
    await decide(lot.lotId, 'REWORK', 20);
    expect((await look(lot.lotNo)).blockedCode).toBe('REWORK_NOT_DONE');
    await record(await issue(lot.lotId, 20), { goodQty: 20 });
    expect((await look(lot.lotNo)).blockedCode).toBeNull();
  });

  it('처분을 덜 정한 LOT 의 전량이 불량이면 열린 부적합을 그대로 쓴다', async () => {
    const lot = await rejectedInDefect();
    await decide(lot.lotId, 'REWORK', 15);
    await prisma.inventory_balance.updateMany({ where: { lot_id: BigInt(lot.lotId) }, data: { on_hand_qty: 15 } });

    const { body } = await send(await issue(lot.lotId, 15), { defectQty: 15 }).expect(201);

    const all = await nonconformancesOf(lot.lotId);
    expect([all.length, body.reworkSplit.nonconformanceNo]).toEqual([1, all[0].nonconformance_no]);
  });

  it('재고가 두 자리에 있으면 앞자리부터 덜고, 이동 중인 재고로는 나누지 않는다', async () => {
    const { lot, workOrderId } = await inRework();
    const [balance] = await prisma.inventory_balance.findMany({ where: { lot_id: BigInt(lot.lotId), on_hand_qty: { gt: 0 } } });
    await prisma.inventory_balance.update({ where: { inventory_balance_id: balance.inventory_balance_id }, data: { on_hand_qty: 3 } });
    const { inventory_balance_id: _id, available_qty: _available, ...rest } = balance;
    const other = await prisma.inventory_balance.create({ data: { ...rest, warehouse_id: f.ids.wh1, location_id: f.ids.loc1a, on_hand_qty: 22, inventory_status_code: 'IN_TRANSIT' } });

    const refused = await send(workOrderId, { goodQty: 20, defectQty: 5 }).expect(400);
    expect(refused.body.errors[0]).toMatchObject({ code: 'STATE_LOCKED', message: expect.stringContaining('이동 중') });
    expect(await prisma.production_result.count({ where: { work_order_id: BigInt(workOrderId) } })).toBe(0);

    await prisma.inventory_balance.update({ where: { inventory_balance_id: other.inventory_balance_id }, data: { inventory_status_code: 'AVAILABLE' } });
    const { body } = await send(workOrderId, { goodQty: 20, defectQty: 5 }).expect(201);
    expect(await stockOf(lot.lotId)).toEqual([[f.ids.loc1a, 20]]);
    expect(await stockOf(body.reworkSplit.lotId)).toEqual([[f.ids.locDefect, 3], [f.ids.loc1a, 2]]);
  });

  it('양품만 있던 실적을 불량이 있게 정정하면 그때 나누고, 나눈 실적은 다시 정정하지 못한다', async () => {
    const { lot, workOrderId } = await inRework();
    const resultId = await record(workOrderId, { goodQty: 25 });

    const { body } = await correct(resultId, { goodQty: 20, defectQty: 5 }).expect(201);

    expect(body.reworkSplit).toMatchObject({ qty: 5 });
    expect(await stockOf(lot.lotId)).toEqual([[f.ids.locDefect, 20]]);
    const refused = await correct(body.productionResultId, { goodQty: 25, defectQty: 0 }).expect(400);
    expect(refused.body.errors[0]).toMatchObject({ code: 'STATE_LOCKED', message: expect.stringContaining('나눈') });
  });

  it('OQC 를 다시 판정한 뒤에는 실적을 정정하지 못한다', async () => {
    const { lot, workOrderId } = await inRework();
    const resultId = await record(workOrderId, { goodQty: 25 });
    await judge(lot.lotId, 'HELD').expect(201);

    const refused = await correct(resultId, { goodQty: 24 }).expect(400);

    expect(refused.body.errors[0]).toMatchObject({ code: 'STATE_LOCKED', message: expect.stringContaining('다시 판정') });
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
