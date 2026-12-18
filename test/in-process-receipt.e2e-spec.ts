/**
 * 재공 재고 — 제품 입고는 재공 LOT 을 재공에서 꺼내 창고로 옮긴다(사용자 결정 2026-12-08). 재공에 남은 만큼만이다.
 * 바탕은 `support/in-process-fixture.ts`(재공창고·재공 W/O). 실적·입고는 API 로 탄다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { InProcessPlace, ensureInProcessWarehouse, inProcessWorkOrder as flagged } from './support/in-process-fixture';
import { WipLotFixture } from './support/wip-lot-fixture';

const RESULTS = '/api/production/production-results';

describe('재공 재고 — 제품 입고가 재공에서 꺼내 옮긴다 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: WipLotFixture;
  let inProcess: InProcessPlace;
  let storeWarehouseId: bigint;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new WipLotFixture(app, prisma, 'INPRCV', ['W-01-10', 'P-02-06']);
    await fx.setup();
    inProcess = await ensureInProcessWarehouse(prisma, fx);
    storeWarehouseId = (await prisma.location.findUniqueOrThrow({ where: { location_id: fx.ids.location } })).warehouse_id;
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  const inProcessWorkOrder = (orderQty: number, lotSize: number) => flagged(prisma, fx, inProcess, orderQty, lotSize);

  const record = (workOrderId: bigint, body: Record<string, unknown>) =>
    fx.http().post(RESULTS).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.workerNo)
      .send({ workOrderId: Number(workOrderId), uomId: Number(fx.ids.uom), resultSourceCode: 'MANUAL', occurredAt: '2026-11-25T03:00:00.000Z', ...body });
  const allocated = (allocations: [bigint, number][]) => ({
    goodQty: allocations.reduce((sum, [, qty]) => sum + qty, 0),
    lotAllocations: allocations.map(([lotId, allocatedQty]) => ({ lotId: Number(lotId), allocatedQty })),
  });
  /** 그 LOT 의 재고 — [재공, 창고] 수량. */
  async function stock(lotId: bigint): Promise<[number, number]> {
    const rows = await prisma.inventory_balance.findMany({ where: { lot_id: lotId } });
    const sum = (inside: boolean) => rows
      .filter((row) => (row.warehouse_id === inProcess.warehouseId) === inside)
      .reduce((total, row) => total + row.on_hand_qty.toNumber(), 0);
    return [sum(true), sum(false)];
  }

  const receipt = (lotId: bigint, qty: number, to: { warehouseId: bigint; locationId: bigint } = { warehouseId: storeWarehouseId, locationId: fx.ids.location }) =>
    fx.http().post('/api/logistics/goods-receipts').set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
      .send({
        receiptTypeCode: 'PRODUCT', plantId: Number(fx.ids.plant), warehouseId: Number(to.warehouseId),
        receiptDatetime: '2026-11-25T04:00:00.000Z', businessDate: '2026-11-25',
        lines: [{
          itemId: Number(fx.ids.itemX), lotId: Number(lotId), receiptQty: qty, uomId: Number(fx.ids.uom),
          qualityStatusCode: 'NORMAL', inventoryStatusCode: 'AVAILABLE', destinationLocationId: Number(to.locationId),
        }],
      });

  it('재공 LOT 의 제품 입고는 재공에서 꺼내 창고로 옮긴다', async () => {
    const { workOrderId, lots } = await inProcessWorkOrder(10, 10);
    const lot = lots[0].lot_id;
    await record(workOrderId, allocated([[lot, 10]])).expect(201);
    await fx.complete(lot, '2026-11-25T03:40:00.000Z').expect(200);

    await receipt(lot, 6).expect(201);

    expect(await stock(lot)).toEqual([4, 6]);
    // 원장 줄 하나가 「재공에서 창고로」다 — 새로 생긴 재고가 아니다.
    const line = await prisma.goods_receipt_line.findFirstOrThrow({
      where: { lot_id: lot }, include: { inventory_transaction_line: true },
    });
    expect(line.inventory_transaction_line).toMatchObject({ from_location_id: inProcess.locationId, to_location_id: fx.ids.location });
  });

  it('완료 스캔을 하지 않은 생산 LOT 은 입고하지 않는다 — 완료하면 입고된다', async () => {
    const { workOrderId, lots } = await inProcessWorkOrder(10, 10);
    const lot = lots[0].lot_id;
    await record(workOrderId, allocated([[lot, 10]])).expect(201);

    const early = await receipt(lot, 10).expect(400);
    expect(early.body.errors).toEqual([expect.objectContaining({ field: 'lines[0].lotId', code: 'STATE_LOCKED' })]);
    expect(await stock(lot)).toEqual([10, 0]);

    await fx.complete(lot, '2026-11-25T03:40:00.000Z').expect(200);
    await receipt(lot, 10).expect(201);
    expect(await stock(lot)).toEqual([0, 10]);
  });

  it('재공에 남은 것보다 많이는 못 넣는다 — 다 넣은 LOT 은 다시 입고되지 않는다', async () => {
    const { workOrderId, lots } = await inProcessWorkOrder(10, 10);
    const lot = lots[0].lot_id;
    await record(workOrderId, allocated([[lot, 10]])).expect(201);
    await fx.complete(lot, '2026-11-25T03:40:00.000Z').expect(200);
    await receipt(lot, 6).expect(201);

    const over = await receipt(lot, 5).expect(400);
    expect(over.body.errors[0]).toMatchObject({ field: 'lines[0].receiptQty', code: 'INVALID' });
    expect(over.body.errors[0].message).toContain('재공에 4 남아');
    expect(await stock(lot)).toEqual([4, 6]);

    await receipt(lot, 4).expect(201);
    await receipt(lot, 1).expect(400);
    expect(await stock(lot)).toEqual([0, 10]);
  });

  it('재공 잔액이 품질 상태로 갈린 LOT 은 한 행에 남은 만큼씩 나눠 넣는다', async () => {
    const { workOrderId, lots } = await inProcessWorkOrder(10, 10);
    const lot = lots[0].lot_id;
    const pqc = await prisma.inspection_request.create({ data: {
      inspection_request_no: `${fx.prefix}-${fx.run}-PQC${fx.next()}`, inspection_type_code: 'PQC', target_type_code: 'WORK_ORDER',
      target_id: workOrderId, work_order_id: workOrderId, item_id: fx.ids.itemX, target_qty: 10, uom_id: fx.ids.uom,
      status_code: 'REQUESTED', requested_at: new Date('2026-11-25T02:00:00.000Z'),
    } });
    await record(workOrderId, allocated([[lot, 4]])).expect(201);
    // 검사 의뢰가 취소된 뒤의 실적은 LOT 을 정상으로 올리고 정상 품질 행에 쌓는다 — 앞의 4 는 검사 대기 행에 남는다.
    await prisma.inspection_request.update({ where: { inspection_request_id: pqc.inspection_request_id }, data: { status_code: 'CANCELLED' } });
    await record(workOrderId, { ...allocated([[lot, 6]]), occurredAt: '2026-11-25T03:30:00.000Z' }).expect(201);
    await fx.complete(lot, '2026-11-25T03:40:00.000Z').expect(200);

    const split = await receipt(lot, 7).expect(400);
    expect(split.body.errors[0].message).toContain('4 이하로 나눠');
    expect(await stock(lot)).toEqual([10, 0]);

    await receipt(lot, 4).expect(201);
    await receipt(lot, 6).expect(201);
    expect(await stock(lot)).toEqual([0, 10]);
  });

  it('재공창고로는 입고할 수 없다', async () => {
    const { workOrderId, lots } = await inProcessWorkOrder(10, 10);
    await fx.result(workOrderId, lots[0].lot_id, 10, '2026-11-25T03:00:00.000Z').expect(201);
    await fx.complete(lots[0].lot_id, '2026-11-25T03:40:00.000Z').expect(200);

    const response = await receipt(lots[0].lot_id, 10, inProcess).expect(400);

    expect(response.body.errors[0]).toMatchObject({ field: 'warehouseId', code: 'INVALID' });
    expect(await stock(lots[0].lot_id)).toEqual([10, 0]);
  });
});
