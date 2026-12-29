/**
 * LOT 을 고르지 않고 올린 양품 — 생산 LOT 이 하나면 서버가 그 LOT 에 담고, 여럿이면 고르게 한다(사용자 결정 2026-12-20).
 * POP 재작업 실적 화면은 LOT 을 보내지 않는다 — 담지 않으면 마감이 그 LOT 을 폐번해 양품을 입고할 길이 없다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { WipLotFixture } from './support/wip-lot-fixture';

describe('LOT 을 고르지 않은 양품 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: WipLotFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new WipLotFixture(app, prisma, 'DEFLOT', ['W-01-10', 'P-02-06']);
    await fx.setup();
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  const record = (workOrderId: bigint, body: Record<string, unknown>) =>
    fx.http().post('/api/production/production-results').set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.workerNo)
      .send({ workOrderId: Number(workOrderId), uomId: Number(fx.ids.uom), resultSourceCode: 'MANUAL', occurredAt: '2026-11-25T03:00:00.000Z', ...body });
  const allocated = async (lotId: bigint) =>
    (await prisma.production_result_lot_allocation.findMany({ where: { lot_id: lotId } })).map((row) => row.allocated_qty.toNumber());

  it('생산 LOT 이 하나인 재작업 W/O 의 양품은 그 LOT 에 담기고, 마감 뒤 제품 입고된다', async () => {
    const { workOrderId, lots: [lot] } = await fx.releasedWorkOrder('x_10', 10);
    await prisma.work_order.update({ where: { work_order_id: workOrderId }, data: { work_order_type_code: 'REWORK' } });

    const { body } = await record(workOrderId, { goodQty: 10 }).expect(201);
    expect(body.lotAllocations).toEqual([expect.objectContaining({ lotId: Number(lot.lot_id), allocatedQty: 10 })]);

    const { version_no: version } = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } });
    await fx.http().post(`/api/production/work-orders/${workOrderId}:close`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
      .set('If-Match', String(version)).send({}).expect(200);
    expect((await prisma.lot.findUniqueOrThrow({ where: { lot_id: lot.lot_id } })).lifecycle_status_code).toBe('ACTIVE');

    await fx.complete(lot.lot_id, '2026-11-25T04:30:00.000Z').expect(200);
    const { warehouse_id: warehouseId } = await prisma.location.findUniqueOrThrow({ where: { location_id: fx.ids.location } });
    await fx.http().post('/api/logistics/goods-receipts').set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).send({
      receiptTypeCode: 'PRODUCT', plantId: Number(fx.ids.plant), warehouseId: Number(warehouseId), receiptDatetime: '2026-11-25T05:00:00.000Z', businessDate: '2026-11-25',
      lines: [{
        itemId: Number(fx.ids.itemX), lotId: Number(lot.lot_id), receiptQty: 10, uomId: Number(fx.ids.uom),
        qualityStatusCode: 'NORMAL', inventoryStatusCode: 'AVAILABLE', destinationLocationId: Number(fx.ids.location),
      }],
    }).expect(201);
  });

  it('생산 LOT 이 여럿이면 400 이고 실적이 남지 않는다 — 폐번된 LOT 은 세지 않는다', async () => {
    const { workOrderId, lots: [first, second] } = await fx.releasedWorkOrder('x_10', 10, 5);

    const { body } = await record(workOrderId, { goodQty: 3 }).expect(400);
    expect(body.errors).toEqual([expect.objectContaining({ field: 'lotAllocations', code: 'REQUIRED', message: '양품을 담을 생산 LOT 을 골라 주세요.' })]);
    expect(await prisma.production_result.count({ where: { work_order_id: workOrderId } })).toBe(0);

    await prisma.lot.update({ where: { lot_id: first.lot_id }, data: { lifecycle_status_code: 'VOIDED' } });
    await record(workOrderId, { goodQty: 3 }).expect(201);
    expect([await allocated(first.lot_id), await allocated(second.lot_id)]).toEqual([[], [3]]);
  });

  it('양품이 없는 실적은 LOT 이 여럿이어도 고르지 않고 받는다', async () => {
    const { workOrderId } = await fx.releasedWorkOrder('x_10', 10, 5);

    const { body } = await record(workOrderId, { goodQty: 0, defectQty: 2 }).expect(201);

    expect(body.lotAllocations ?? []).toEqual([]);
  });

  it('일부만 담은 배분은 그대로 둔다', async () => {
    const { workOrderId, lots: [lot] } = await fx.releasedWorkOrder('x_10', 10);

    await record(workOrderId, { goodQty: 5, lotAllocations: [{ lotId: Number(lot.lot_id), allocatedQty: 2 }] }).expect(201);

    expect(await allocated(lot.lot_id)).toEqual([2]);
  });

  it('양품 0.3 을 0.1 과 0.2 로 나눠 담는다 — 소수 단위(KG) W/O 다(EA 는 정수만 받는다 · 결함 13)', async () => {
    const { workOrderId, lots } = await fx.releasedWorkOrder('x_10', 10, 5);
    const kg = await prisma.uom.findFirstOrThrow({ where: { uom_code: 'KG' } });
    await prisma.work_order.update({ where: { work_order_id: workOrderId }, data: { uom_id: kg.uom_id } });
    await prisma.lot.updateMany({ where: { lot_id: { in: lots.map((lot) => lot.lot_id) } }, data: { uom_id: kg.uom_id } });

    await record(workOrderId, { uomId: Number(kg.uom_id), goodQty: 0.3, lotAllocations: [0.1, 0.2].map((allocatedQty, index) => ({ lotId: Number(lots[index].lot_id), allocatedQty })) }).expect(201);

    expect([await allocated(lots[0].lot_id), await allocated(lots[1].lot_id)]).toEqual([[0.1], [0.2]]);
  });
});
