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
import { WipLotFixture, contractValidator } from './support/wip-lot-fixture';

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
    fx = new WipLotFixture(app, prisma, 'INPRCV', ['W-01-10', 'P-02-06', 'W-01-06', 'W-01-13']);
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

  /** LOT 조회의 제품 입고 두 칸 — [입고할 수 있는 양, 입고한 양]. 계약 응답과도 맞춘다. */
  async function receivable(lotId: bigint): Promise<[number, number]> {
    const body = (await fx.http().get(`/api/trace/lots/${lotId}`).query({ withProgress: true }).set('Cookie', fx.cookie).expect(200)).body;
    expect(contractValidator('logistics-01자재창고.json', 'GET /trace/lots/{lotId}')(body)).toBe(true);
    return [body.lot.progress.receivableQty, body.lot.progress.receivedQty];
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

  it('재공에 남은 것보다 많이는 못 넣는다 — 다 넣은 LOT 은 다시 입고되지 않는다(LOT 조회의 입고할 수 있는 양과 같다)', async () => {
    const { workOrderId, lots } = await inProcessWorkOrder(10, 10);
    const lot = lots[0].lot_id;
    await record(workOrderId, allocated([[lot, 10]])).expect(201);
    await fx.complete(lot, '2026-11-25T03:40:00.000Z').expect(200);
    await receipt(lot, 6).expect(201);
    expect(await receivable(lot)).toEqual([4, 6]);

    const over = await receipt(lot, 5).expect(400);
    expect(over.body.errors[0]).toMatchObject({ field: 'lines[0].receiptQty', code: 'INVALID' });
    expect(over.body.errors[0].message).toContain('재공에 4 남아');
    expect(await stock(lot)).toEqual([4, 6]);

    await receipt(lot, 4).expect(201);
    expect(await receivable(lot)).toEqual([0, 10]);
    await receipt(lot, 1).expect(400);
    expect(await stock(lot)).toEqual([0, 10]);
  });

  it('재공 잔액이 품질 상태로 갈린 LOT 은 한 행에 남은 만큼씩 나눠 넣는다 — LOT 조회는 한 줄로 넣을 수 있는 양을 낸다', async () => {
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

    expect(await receivable(lot)).toEqual([4, 0]);
    const split = await receipt(lot, 7).expect(400);
    expect(split.body.errors[0].message).toContain('4 이하로 나눠');
    expect(await stock(lot)).toEqual([10, 0]);

    await receipt(lot, 4).expect(201);
    expect(await receivable(lot)).toEqual([6, 4]);
    await receipt(lot, 6).expect(201);
    expect(await stock(lot)).toEqual([0, 10]);
  });

  /** 10 을 만들어 여러 번에 나눠 입고한 재공 LOT — 입고 id 를 입고한 차례로 낸다. */
  async function receivedLot(...quantities: number[]): Promise<{ lot: bigint; receipts: bigint[] }> {
    const { workOrderId, lots } = await inProcessWorkOrder(10, 10);
    const lot = lots[0].lot_id;
    await record(workOrderId, allocated([[lot, 10]])).expect(201);
    await fx.complete(lot, '2026-11-25T03:40:00.000Z').expect(200);
    const receipts: bigint[] = [];
    for (const qty of quantities) receipts.push(BigInt((await receipt(lot, qty).expect(201)).body.goodsReceipt.goodsReceiptId as number));
    return { lot, receipts };
  }
  const progress = async (goodsReceiptId: bigint) =>
    (await fx.http().get(`/api/logistics/document-progress/GOODS_RECEIPT/${goodsReceiptId}`).set('Cookie', fx.cookie).expect(200)).body;
  /** 취소 요청·결재는 `logistics-document-progress.e2e-spec.ts` 가 본다 — 여기서는 승인된 뒤의 실행만 탄다. */
  async function cancel(goodsReceiptId: bigint) {
    const { version_no } = await prisma.goods_receipt.update({ where: { goods_receipt_id: goodsReceiptId }, data: { status_code: 'CANCEL_REQUESTED' } });
    return fx.http().post(`/api/logistics/document-progress/GOODS_RECEIPT/${goodsReceiptId}:cancel`)
      .set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('If-Match', String(version_no));
  }
  const putaways = async (goodsReceiptId: bigint) =>
    (await prisma.putaway_task.findMany({ where: { goods_receipt_line: { goods_receipt_id: goodsReceiptId } } })).map((task) => task.status_code);

  it('나눠 넣은 제품 입고를 하나씩 취소하면 그 몫만 재공으로 돌아가고 그 입고의 적치 지시만 닫힌다', async () => {
    const { lot, receipts: [first, second] } = await receivedLot(6, 4);
    expect(await stock(lot)).toEqual([0, 10]);
    for (const id of [first, second]) expect(await progress(id)).toMatchObject({ successors: [], progress: { cancellable: true, successorCount: 0 } });

    expect((await cancel(first)).status).toBe(200);

    expect(await stock(lot)).toEqual([6, 4]);
    expect([await putaways(first), await putaways(second)]).toEqual([['CANCELLED'], ['PENDING']]);

    expect((await cancel(second)).status).toBe(200);
    expect(await stock(lot)).toEqual([10, 0]);
    expect(await putaways(second)).toEqual(['CANCELLED']);
    // 돌아온 만큼 다시 입고된다.
    await receipt(lot, 10).expect(201);
  });

  it('입고한 재고가 그 뒤에 나갔으면 취소하지 못한다 — 같은 LOT 이라도 다른 위치에 넣었거나 나간 뒤에 넣은 입고는 취소된다', async () => {
    const { lot, receipts: [moved] } = await receivedLot(6);
    const { location_id, warehouse_id, location_name } = await prisma.location.findUniqueOrThrow({ where: { location_id: fx.ids.location } });
    const other = await prisma.location.create({ data: { warehouse_id, location_name, location_code: `${fx.prefix}-${fx.run}-L2` } });
    const still = BigInt((await receipt(lot, 3, { warehouseId: warehouse_id, locationId: other.location_id }).expect(201)).body.goodsReceipt.goodsReceiptId as number);
    const { receipts: [unrelated] } = await receivedLot(1);
    await fx.http().post('/api/logistics/goods-issues').set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).send({
      issueTypeCode: 'OTHER', reasonCode: 'OTHER', sourceDocumentTypeCode: 'GOODS_RECEIPT', sourceDocumentId: Number(unrelated),
      sourceWarehouseId: Number(warehouse_id), issuedAt: '2026-11-25T05:00:00.000Z', businessDate: '2026-11-25', occurredAt: '2026-11-25T05:00:00.000Z', postImmediately: true,
      lines: [{ itemId: Number(fx.ids.itemX), lotId: Number(lot), issueQty: 1, uomId: Number(fx.ids.uom), sourceLocationId: Number(location_id) }],
    }).expect(201);
    const later = BigInt((await receipt(lot, 1).expect(201)).body.goodsReceipt.goodsReceiptId as number);

    expect(await progress(moved)).toMatchObject({
      successors: [{ successorTypeCode: 'INVENTORY_TRANSACTION' }], progress: { cancellable: false, cancelBlockedReasonCode: 'SUCCESSOR_EXISTS' },
    });
    const refused = await cancel(moved);
    expect(refused.status).toBe(400);
    expect(refused.body.errors[0]).toMatchObject({ code: 'SUCCESSOR_EXISTS' });
    expect(await stock(lot)).toEqual([0, 9]);
    expect(await putaways(moved)).toEqual(['PENDING']);

    for (const id of [still, later]) expect((await cancel(id)).status).toBe(200);
    expect(await stock(lot)).toEqual([4, 5]);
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
