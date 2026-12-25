/**
 * 재공 재고 — 자재 투입 스캔을 쓰지 않는 공정의 W/O 는 실적만큼 재공의 BOM 자재를 서버가 뺀다(사용자 결정 2026-12-09).
 * 받는 쪽 Q(공정 하나)는 투입 스캔을 쓰지 않고 BOM 자재가 반제품 X(개당 1)다. X 는 재공에 재고를 잡는 W/O 가 만든다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture } from './support/final-close-fixture';
import { InProcessPlace, ensureInProcessWarehouse, inProcessWorkOrder } from './support/in-process-fixture';

const AT = (hour: number, minute = 0) => `2026-11-25T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.000Z`;

describe('재공 재고 — 스캔을 쓰지 않는 공정의 자동 차감 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;
  let inProcess: InProcessPlace;
  let itemX: bigint;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'INPAUT');
    await fx.setup();
    inProcess = await ensureInProcessWarehouse(prisma, fx.wip);
    itemX = fx.wip.ids.itemX;
    await prisma.routing_operation.update({ where: { routing_operation_id: fx.ids.operationQ }, data: { material_input_managed: false } });
    await prisma.bom_component.updateMany({ where: { routing_operation_id: fx.ids.operationQ }, data: { component_item_id: itemX } });
  }, 120_000);

  // 먼저 만든 LOT 부터 빼므로 앞 시험이 재공에 남긴 X 를 비운다 — 시험마다 재공의 X 는 그 시험이 만든 것뿐이다.
  beforeEach(async () => {
    await prisma.inventory_balance.updateMany({ where: { item_id: itemX, warehouse_id: inProcess.warehouseId }, data: { on_hand_qty: 0 } });
  });

  afterAll(async () => {
    await app.close();
  });

  /** 재공에 `qty` 가 잡힌 X 생산 LOT. */
  async function inProcessLot(qty: number): Promise<bigint> {
    const { workOrderId, lots } = await inProcessWorkOrder(prisma, fx.wip, inProcess, qty, qty);
    await fx.wip.result(workOrderId, lots[0].lot_id, qty, AT(0)).expect(201);
    return lots[0].lot_id;
  }
  async function consumer() {
    const { workOrderId, slots } = await fx.released('q_10', 10, 1);
    return { workOrderId, product: slots[0].lot_id };
  }
  const inProcessQty = async (lotId: bigint): Promise<number> =>
    (await prisma.inventory_balance.findMany({ where: { lot_id: lotId, warehouse_id: inProcess.warehouseId } })).reduce((sum, row) => sum + row.on_hand_qty.toNumber(), 0);
  /** 그 W/O 의 자동 투입 기록 — [LOT, 수량, 상태] 를 등록 순서로. */
  const autos = async (workOrderId: bigint) =>
    (await prisma.material_consumption.findMany({ where: { work_order_id: workOrderId }, orderBy: { material_consumption_id: 'asc' } }))
      .map((row) => [row.consumption_type_code, row.lot_id, row.input_qty.toNumber(), row.status_code]);
  const correct = (resultId: number, goodQty: number) =>
    fx.http().post(`/api/production/production-results/${resultId}:correct`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
      .set('X-Worker-No', fx.wip.workerNo).send({ reasonCode: 'ACTUAL_QTY_DIFF', goodQty });
  const giveBack = (workOrderId: bigint, lotId: bigint, qty: number, destination: 'WAREHOUSE' | 'IN_PROCESS') =>
    fx.http().post(`/api/production/work-orders/${workOrderId}/close-adjustments`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
      .send({ kind: 'PRODUCTION_LOT_RETURN', lotId: Number(lotId), qty, destination }).expect(201);
  const adjust = (workOrderId: bigint, body: Record<string, unknown>) =>
    fx.http().post(`/api/production/work-orders/${workOrderId}/close-adjustments`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).send(body).expect(201);
  /** 사 온 X 봉지를 이 W/O 로 출고한다. */
  async function issuePurchased(workOrderId: bigint, qty: number, at: string): Promise<bigint> {
    const purchased = await prisma.lot.create({ data: {
      lot_no: `${fx.prefix}-${fx.run}-PX${fx.wip.next()}`, item_id: itemX, lot_type_code: 'MATERIAL', plant_id: fx.wip.ids.plant,
      initial_qty: qty, uom_id: fx.uom, source_type_code: 'GOODS_RECEIPT', source_id: 0, status_code: 'NORMAL', lifecycle_status_code: 'ACTIVE',
    } });
    await fx.stock(purchased.lot_id, qty);
    await fx.issue(purchased.lot_id, qty, workOrderId, at);
    return purchased.lot_id;
  }
  /** 창고로 되돌린 것까지 그 LOT 의 재고 전부. */
  const stockQty = async (lotId: bigint): Promise<number> =>
    (await prisma.inventory_balance.findMany({ where: { lot_id: lotId } })).reduce((sum, row) => sum + row.on_hand_qty.toNumber(), 0);
  const material = async (workOrderId: bigint) => (await fx.preview(workOrderId).expect(200)).body.materials[0];

  it('실적을 올리면 재공의 BOM 자재를 실적 수량만큼 먼저 만든 LOT 부터 빼고, 그 양으로 최종 마감된다', async () => {
    const [first, second] = [await inProcessLot(6), await inProcessLot(10)];
    const { workOrderId, product } = await consumer();

    const response = await fx.result(workOrderId, product, 4, AT(1)).expect(201);
    expect([await inProcessQty(first), await inProcessQty(second)]).toEqual([2, 10]);
    await fx.result(workOrderId, product, 6, AT(2)).expect(201);

    expect([await inProcessQty(first), await inProcessQty(second)]).toEqual([0, 6]);
    expect(await autos(workOrderId)).toEqual([
      ['IN_PROCESS_AUTO', first, 4, 'RECORDED'], ['IN_PROCESS_AUTO', first, 2, 'RECORDED'], ['IN_PROCESS_AUTO', second, 4, 'RECORDED'],
    ]);
    // 투입 번호는 그 실적 번호에서 나오고, 원장은 재공에서 뺀 투입 원장이다(원천 = 그 투입 기록).
    const record = await prisma.material_consumption.findFirstOrThrow({ where: { work_order_id: workOrderId }, orderBy: { material_consumption_id: 'asc' } });
    expect(record.consumption_no).toBe(`${response.body.productionResultNo}-A1`);
    const ledger = await prisma.inventory_transaction.findFirstOrThrow({
      where: { source_document_type_code: 'MATERIAL_CONSUMPTION', source_document_id: record.material_consumption_id }, include: { inventory_transaction_line: true },
    });
    expect(ledger.transaction_type_code).toBe('IN_PROCESS_INPUT');
    expect(ledger.inventory_transaction_line.map((line) => [line.from_location_id, line.to_location_id, line.qty.toNumber()])).toEqual([[inProcess.locationId, null, 4]]);

    expect((await fx.close(workOrderId)).status).toBe(200);
    // 자동 차감한 양이 대조 줄에 실린다 — 화면이 「실제 사용 LOT 은 추정」 경고를 붙이는 표시다.
    expect(await material(workOrderId)).toMatchObject({ expectedQty: 10, issuedQty: 10, actualQty: 10, judgement: 'MATCH', autoDeductedQty: 10 });
    expect((await fx.finalize(workOrderId)).status).toBe(200);
    // 어느 LOT 을 썼는지는 서버가 고른 것이다 — 계보는 «출고 순서» 방식(추정)으로 선다.
    expect(await fx.matches(workOrderId)).toEqual([[product, first, 6, 'FINAL_CLOSE_ISSUE_ORDER'], [product, second, 4, 'FINAL_CLOSE_ISSUE_ORDER']]);
  });

  it('재공에 모자라면 있는 만큼만 빼고 실적은 받는다 — 최종 마감은 부족으로 막힌다', async () => {
    const lot = await inProcessLot(6);
    const { workOrderId, product } = await consumer();

    await fx.result(workOrderId, product, 10, AT(1)).expect(201);

    expect(await inProcessQty(lot)).toBe(0);
    expect(await autos(workOrderId)).toEqual([['IN_PROCESS_AUTO', lot, 6, 'RECORDED']]);
    expect((await fx.close(workOrderId)).status).toBe(200);
    const blocked = await fx.finalize(workOrderId);
    expect(blocked.status).toBe(409);
    expect(blocked.body.meta).toEqual({ reasons: [{ code: 'CONSUMPTION_MISMATCH', items: [{ itemId: Number(itemX), diffQty: -4, judgement: 'SHORTAGE' }] }] });
  });

  it('이 W/O 로 출고된 품목은 자동으로 빼지 않는다', async () => {
    const lot = await inProcessLot(10);
    const { workOrderId, product } = await consumer();
    await issuePurchased(workOrderId, 10, AT(0, 30));

    await fx.result(workOrderId, product, 10, AT(1)).expect(201);

    expect(await inProcessQty(lot)).toBe(10);
    expect(await autos(workOrderId)).toEqual([]);
    expect(await material(workOrderId)).not.toHaveProperty('autoDeductedQty');
  });

  it('자동으로 뺀 뒤 같은 품목이 출고돼도 실적을 줄이면 뺀 만큼 재공으로 돌아온다 — 실적을 다시 늘려도 더 빼지 않는다', async () => {
    const lot = await inProcessLot(10);
    const { workOrderId, product } = await consumer();
    const original = await fx.result(workOrderId, product, 8, AT(1)).expect(201);
    await issuePurchased(workOrderId, 10, AT(2));

    const down = await correct(original.body.productionResultId, 5).expect(201);
    expect(await inProcessQty(lot)).toBe(5);
    const up = await correct(down.body.productionResultId, 9).expect(201);
    expect(await inProcessQty(lot)).toBe(5);

    await fx.http().post(`/api/production/production-results/${up.body.productionResultId}:cancel`).set('Cookie', fx.cookie)
      .set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.wip.workerNo).send({ reasonCode: 'MISENTRY' }).expect(201);
    expect(await inProcessQty(lot)).toBe(10);
    expect((await autos(workOrderId)).map((row) => row[3])).toEqual(['CANCELLED', 'CANCELLED']);
  });

  it('검사 대기인 LOT 과 투입 스캔을 쓰는 공정은 자동으로 빼지 않는다', async () => {
    const pending = await inProcessLot(10);
    await prisma.lot.update({ where: { lot_id: pending }, data: { status_code: 'INSPECTION_PENDING' } });
    const first = await consumer();
    await fx.result(first.workOrderId, first.product, 10, AT(1)).expect(201);
    expect(await inProcessQty(pending)).toBe(10);

    await prisma.lot.update({ where: { lot_id: pending }, data: { status_code: 'NORMAL' } });
    await prisma.routing_operation.update({ where: { routing_operation_id: fx.ids.operationQ }, data: { material_input_managed: true } });
    try {
      const scanned = await consumer();
      await fx.result(scanned.workOrderId, scanned.product, 10, AT(2)).expect(201);
      expect(await inProcessQty(pending)).toBe(10);
    } finally {
      await prisma.routing_operation.update({ where: { routing_operation_id: fx.ids.operationQ }, data: { material_input_managed: false } });
    }
  });

  it('실적을 정정하면 자동 차감도 바뀐 실적 합에 맞춘다 — 줄면 되돌리고 늘면 더 뺀다', async () => {
    const lot = await inProcessLot(10);
    const { workOrderId, product } = await consumer();
    const original = await fx.result(workOrderId, product, 8, AT(1)).expect(201);
    expect(await inProcessQty(lot)).toBe(2);

    const down = await correct(original.body.productionResultId, 5).expect(201);

    expect(await inProcessQty(lot)).toBe(5);
    expect(await autos(workOrderId)).toEqual([['IN_PROCESS_AUTO', lot, 8, 'CANCELLED'], ['IN_PROCESS_AUTO', lot, 5, 'RECORDED']]);
    // 되돌린 투입의 원 원장은 남고, 그것을 가리키는 역원장이 선다.
    const cancelled = await prisma.material_consumption.findFirstOrThrow({ where: { work_order_id: workOrderId, status_code: 'CANCELLED' } });
    const ledgers = await prisma.inventory_transaction.findMany({
      where: { source_document_type_code: 'MATERIAL_CONSUMPTION', source_document_id: cancelled.material_consumption_id }, orderBy: { inventory_transaction_id: 'asc' },
    });
    expect(ledgers.map((ledger) => ledger.reversal_of_transaction_id)).toEqual([null, ledgers[0].inventory_transaction_id]);
    expect((await material(workOrderId)).autoDeductedQty).toBe(5);

    await correct(down.body.productionResultId, 9).expect(201);
    expect(await inProcessQty(lot)).toBe(1);
    expect((await autos(workOrderId)).slice(1)).toEqual([['IN_PROCESS_AUTO', lot, 5, 'RECORDED'], ['IN_PROCESS_AUTO', lot, 4, 'RECORDED']]);
  });

  it.each(['IN_PROCESS', 'WAREHOUSE'] as const)('남은 것을 되돌린 뒤(%s) 그만큼 실적을 줄여 정정하면 재고는 그대로이고 최종 마감된다', async (destination) => {
    const lot = await inProcessLot(10);
    const { workOrderId, product } = await consumer();
    const original = await fx.result(workOrderId, product, 10, AT(1)).expect(201);
    await giveBack(workOrderId, lot, 2, destination);

    await correct(original.body.productionResultId, 8).expect(201);

    expect(await stockQty(lot)).toBe(2);
    expect(await autos(workOrderId)).toEqual([['IN_PROCESS_AUTO', lot, 10, 'RECORDED']]);
    expect((await fx.close(workOrderId, FinalCloseFixture.UNDER)).status).toBe(200);
    expect(await material(workOrderId)).toMatchObject({ expectedQty: 8, actualQty: 8, judgement: 'MATCH' });
    expect((await fx.finalize(workOrderId)).status).toBe(200);
  });

  it('되돌린 양보다 실적을 더 줄이면 나머지만 재공으로 돌아온다', async () => {
    const lot = await inProcessLot(10);
    const { workOrderId, product } = await consumer();
    const original = await fx.result(workOrderId, product, 10, AT(1)).expect(201);
    await giveBack(workOrderId, lot, 2, 'IN_PROCESS');

    await correct(original.body.productionResultId, 5).expect(201);

    expect(await stockQty(lot)).toBe(5);
    // 되돌림 2 는 투입 위에 서 있다 — 쓴 5 에 되돌린 2 를 더한 7 을 다시 뺀다.
    expect(await autos(workOrderId)).toEqual([['IN_PROCESS_AUTO', lot, 10, 'CANCELLED'], ['IN_PROCESS_AUTO', lot, 7, 'RECORDED']]);
    expect(await material(workOrderId)).toMatchObject({ actualQty: 5, judgement: 'MATCH' });
  });

  it('되돌린 뒤 실적을 더 올리면 되돌린 만큼도 다시 뺀다', async () => {
    const lot = await inProcessLot(10);
    const { workOrderId, product } = await consumer();
    await fx.result(workOrderId, product, 8, AT(1)).expect(201);
    await giveBack(workOrderId, lot, 3, 'IN_PROCESS');

    await fx.result(workOrderId, product, 2, AT(2)).expect(201);

    expect(await stockQty(lot)).toBe(0);
    expect(await material(workOrderId)).toMatchObject({ actualQty: 10, judgement: 'MATCH' });
  });

  it('여러 LOT 에서 뺐어도 되돌린 LOT 의 투입은 되돌린 양보다 적어지지 않는다 — 만든 것보다 많은 재고가 서지 않는다', async () => {
    const [first, second] = [await inProcessLot(5), await inProcessLot(5)];
    const { workOrderId, product } = await consumer();
    const original = await fx.result(workOrderId, product, 10, AT(1)).expect(201);
    await giveBack(workOrderId, second, 3, 'IN_PROCESS');

    await correct(original.body.productionResultId, 4).expect(201);

    expect([await stockQty(first), await stockQty(second)]).toEqual([1, 5]);
    expect((await autos(workOrderId)).filter((row) => row[3] === 'RECORDED')).toEqual([
      ['IN_PROCESS_AUTO', first, 4, 'RECORDED'], ['IN_PROCESS_AUTO', second, 3, 'RECORDED'],
    ]);
    expect(await material(workOrderId)).toMatchObject({ actualQty: 4, judgement: 'MATCH' });
  });

  it('이관받은 만큼은 재공에서 빼지 않는다 — 받은 뒤 버린 양은 다시 뺀다', async () => {
    const lot = await inProcessLot(20);
    const [sender, receiver] = [await consumer(), await consumer()];
    const bag = await issuePurchased(sender.workOrderId, 13, AT(0, 30));
    await fx.result(sender.workOrderId, sender.product, 10, AT(1)).expect(201);
    await adjust(sender.workOrderId, { kind: 'TRANSFER', lotId: Number(bag), qty: 3, toWorkOrderId: Number(receiver.workOrderId) });

    await fx.result(receiver.workOrderId, receiver.product, 4, AT(2)).expect(201);
    expect(await inProcessQty(lot)).toBe(19);
    await adjust(receiver.workOrderId, { kind: 'SCRAP', lotId: Number(bag), qty: 1, reason: '바닥에 쏟음' });
    await fx.result(receiver.workOrderId, receiver.product, 6, AT(3)).expect(201);

    expect(await inProcessQty(lot)).toBe(12);
    expect(await material(receiver.workOrderId)).toMatchObject({ actualQty: 10, judgement: 'MATCH' });
  });

  it('자동으로 뺀 반제품을 이관한 뒤 실적을 줄여도 이관한 양은 재공으로 돌아오지 않는다', async () => {
    const lot = await inProcessLot(10);
    const [sender, receiver] = [await consumer(), await consumer()];
    const original = await fx.result(sender.workOrderId, sender.product, 10, AT(1)).expect(201);
    await adjust(sender.workOrderId, { kind: 'TRANSFER', lotId: Number(lot), qty: 3, toWorkOrderId: Number(receiver.workOrderId) });

    await correct(original.body.productionResultId, 5).expect(201);

    // 만든 10 = 쓴 5 + 이관한 3 + 재공 2
    expect(await inProcessQty(lot)).toBe(2);
    expect(await material(sender.workOrderId)).toMatchObject({ actualQty: 5, judgement: 'MATCH' });
  });
});
