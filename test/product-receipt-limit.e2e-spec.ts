/**
 * 생산 LOT 의 제품 입고 상한 — 만든 만큼까지만 입고한다(사용자 결정 2026-12-20).
 * 재공창고가 없는 공장이다 — 재공 LOT 의 상한은 `in-process-receipt.e2e-spec.ts` 가, 긴급 직행은 `logistics-shipment.e2e-spec.ts` 가 본다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { WipLotFixture, contractValidator } from './support/wip-lot-fixture';

describe('생산 LOT 의 제품 입고 상한 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: WipLotFixture;
  let warehouseId: bigint;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new WipLotFixture(app, prisma, 'PRDLIM', ['W-01-10', 'P-02-06']);
    await fx.setup();
    warehouseId = (await prisma.location.findUniqueOrThrow({ where: { location_id: fx.ids.location } })).warehouse_id;
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  /** 양품 15 를 담고 완료한 생산 LOT. */
  async function producedLot(): Promise<bigint> {
    const { workOrderId, lots } = await fx.releasedWorkOrder('x_10', 15);
    await fx.result(workOrderId, lots[0].lot_id, 15, '2026-11-25T03:00:00.000Z').expect(201);
    await fx.complete(lots[0].lot_id, '2026-11-25T03:40:00.000Z').expect(200);
    return lots[0].lot_id;
  }
  const receipt = (lotId: bigint, quantities: number[], receiptTypeCode = 'PRODUCT') =>
    fx.http().post('/api/logistics/goods-receipts').set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).send({
      receiptTypeCode, plantId: Number(fx.ids.plant), warehouseId: Number(warehouseId), receiptDatetime: '2026-11-25T04:00:00.000Z', businessDate: '2026-11-25',
      lines: quantities.map((receiptQty) => ({
        itemId: Number(fx.ids.itemX), lotId: Number(lotId), receiptQty, uomId: Number(fx.ids.uom),
        qualityStatusCode: 'NORMAL', inventoryStatusCode: 'AVAILABLE', destinationLocationId: Number(fx.ids.location),
      })),
    });
  /** LOT 조회의 제품 입고 두 칸 — [입고할 수 있는 양, 입고한 양]. 계약 응답과도 맞춘다. */
  async function receivable(lotId: bigint): Promise<[number, number]> {
    const body = (await fx.http().get(`/api/trace/lots/${lotId}`).query({ withProgress: true }).set('Cookie', fx.cookie).expect(200)).body;
    expect(contractValidator('logistics-01자재창고.json', 'GET /trace/lots/{lotId}')(body)).toBe(true);
    return [body.lot.progress.receivableQty, body.lot.progress.receivedQty];
  }
  const stock = async (lotId: bigint) =>
    (await prisma.inventory_balance.findMany({ where: { lot_id: lotId } })).reduce((sum, row) => sum + row.on_hand_qty.toNumber(), 0);

  it('나눠 입고해도 합계가 만든 양품을 넘지 못한다 — 남은 만큼은 받는다(LOT 조회의 입고할 수 있는 양과 같다)', async () => {
    const lot = await producedLot();
    expect(await receivable(lot)).toEqual([15, 0]);
    await receipt(lot, [10]).expect(201);
    expect(await receivable(lot)).toEqual([5, 10]);

    const over = await receipt(lot, [6]).expect(400);
    expect(over.body.errors).toEqual([expect.objectContaining({
      field: 'lines[0].receiptQty', code: 'INVALID', message: '이 LOT 은 5 까지 입고할 수 있습니다(양품 15 · 이미 입고 10).',
    })]);
    expect(await stock(lot)).toBe(10);

    await receipt(lot, [5]).expect(201);
    expect(await receivable(lot)).toEqual([0, 15]);
    await receipt(lot, [1]).expect(400);
    expect(await stock(lot)).toBe(15);
  });

  it('한 요청에 같은 LOT 이 두 줄이면 합계로 본다', async () => {
    const lot = await producedLot();

    const over = await receipt(lot, [10, 6]).expect(400);

    expect(over.body.errors).toEqual([expect.objectContaining({ field: 'lines[1].receiptQty', code: 'INVALID' })]);
    expect(await stock(lot)).toBe(0);
    await receipt(lot, [10, 5]).expect(201);
  });

  it('취소가 끝난 입고는 세지 않는다 — 취소를 요청만 한 입고는 아직 센다', async () => {
    const lot = await producedLot();
    await receipt(lot, [15]).expect(201);
    const setStatus = (status_code: string) => prisma.goods_receipt.updateMany({ where: { goods_receipt_line: { some: { lot_id: lot } } }, data: { status_code } });

    await setStatus('CANCEL_REQUESTED');
    expect(await receivable(lot)).toEqual([0, 15]);
    await receipt(lot, [15]).expect(400);
    await setStatus('CANCELLED');
    expect(await receivable(lot)).toEqual([15, 0]);
    await receipt(lot, [15]).expect(201);
  });

  it('나눈 LOT 은 제품 입고하지 않는다 — 떼어 낼 때 이미 재고에 있다(LOT 조회도 자재 LOT 처럼 0)', async () => {
    const parent = await producedLot();
    const child = await prisma.lot.create({ data: {
      lot_no: `${fx.prefix}-${fx.run}-S${fx.next()}`, item_id: fx.ids.itemX, lot_type_code: 'PRODUCTION', plant_id: fx.ids.plant, parent_lot_id: parent,
      initial_qty: 5, uom_id: fx.ids.uom, source_type_code: 'PRODUCT_LOT_SPLIT', source_id: parent, status_code: 'NORMAL',
    } });

    const response = await receipt(child.lot_id, [5]).expect(400);

    expect(response.body.errors).toEqual([expect.objectContaining({ field: 'lines[0].lotId', code: 'INVALID' })]);
    expect(await stock(child.lot_id)).toBe(0);
    expect(await receivable(child.lot_id)).toEqual([0, 0]);
    expect(await receivable(await fx.materialLot())).toEqual([0, 0]);
  });

  it('고객 반품은 막지 않고, 돌아온 양이 제품 입고의 남은 양을 줄이지도 않는다', async () => {
    const lot = await producedLot();
    await receipt(lot, [10]).expect(201);

    await receipt(lot, [10], 'RETURN').expect(201);
    expect(await receivable(lot)).toEqual([5, 10]);
    await receipt(lot, [5]).expect(201);

    expect(await stock(lot)).toBe(25);
  });
});
