/**
 * 재공 재고 — 실적 정정은 LOT 마다 바뀐 만큼 재공을 맞춘다(사용자 결정 2026-12-08).
 * 바탕은 `support/in-process-fixture.ts`(재공창고·재공 W/O). 실적·정정은 API 로 탄다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { InventoryPostingService } from '../src/core/inventory-posting';
import { PrismaService } from '../src/prisma/prisma.service';
import { InProcessPlace, ensureInProcessWarehouse, inProcessWorkOrder as flagged } from './support/in-process-fixture';
import { WipLotFixture } from './support/wip-lot-fixture';

const RESULTS = '/api/production/production-results';

describe('재공 재고 — 실적 정정이 바뀐 만큼 맞춘다 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: WipLotFixture;
  let inProcess: InProcessPlace;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new WipLotFixture(app, prisma, 'INPCOR');
    await fx.setup();
    inProcess = await ensureInProcessWarehouse(prisma, fx);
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
  const correct = (resultId: number, body: Record<string, unknown>) =>
    fx.http().post(`${RESULTS}/${resultId}:correct`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.workerNo)
      .send({ reasonCode: 'MISENTRY', ...body });

  /** 그 LOT 의 재고 — [재공, 창고] 수량. */
  async function stock(lotId: bigint): Promise<[number, number]> {
    const rows = await prisma.inventory_balance.findMany({ where: { lot_id: lotId } });
    const sum = (inside: boolean) => rows
      .filter((row) => (row.warehouse_id === inProcess.warehouseId) === inside)
      .reduce((total, row) => total + row.on_hand_qty.toNumber(), 0);
    return [sum(true), sum(false)];
  }
  const ledgerOf = (productionResultId: number) =>
    prisma.inventory_transaction.findMany({
      where: { source_document_type_code: 'PRODUCTION_RESULT', source_document_id: BigInt(productionResultId) },
      include: { inventory_transaction_line: { orderBy: { line_no: 'asc' } } },
    });

  it('양품을 줄이면 줄어든 만큼 재공에서 빼고, 늘리면 더한다 — 영업일은 원 실적의 것이다', async () => {
    const { workOrderId, lots } = await inProcessWorkOrder(20, 10);
    const [a, b] = lots.map((lot) => lot.lot_id);
    const original = await record(workOrderId, { ...allocated([[a, 6], [b, 4]]), businessDate: '2026-11-20' }).expect(201);

    const down = await correct(original.body.productionResultId, { goodQty: 5 }).expect(201);

    expect([await stock(a), await stock(b)]).toEqual([[3, 0], [2, 0]]);
    const [ledger] = await ledgerOf(down.body.productionResultId);
    expect(ledger).toMatchObject({ transaction_type_code: 'PRODUCTION_OUTPUT', transaction_no: down.body.productionResultNo });
    expect(ledger.business_date.toISOString().slice(0, 10)).toBe('2026-11-20');
    // 줄어든 만큼만 재공에서 나간다 — 6→3, 4→2.
    expect(ledger.inventory_transaction_line.map((line) => [line.from_location_id, line.to_location_id, line.qty.toNumber()]))
      .toEqual([[inProcess.locationId, null, 3], [inProcess.locationId, null, 2]]);

    await correct(down.body.productionResultId, { reasonCode: 'ACTUAL_QTY_DIFF', goodQty: 15 }).expect(201);
    expect([await stock(a), await stock(b)]).toEqual([[9, 0], [6, 0]]);
  });

  it('사유만 바꾸는 정정은 재공을 건드리지 않는다', async () => {
    const { workOrderId, lots } = await inProcessWorkOrder(10, 10);
    const original = await record(workOrderId, allocated([[lots[0].lot_id, 10]])).expect(201);

    const reasonOnly = await correct(original.body.productionResultId, { note: '사유만' }).expect(201);

    expect(await stock(lots[0].lot_id)).toEqual([10, 0]);
    expect(await ledgerOf(reasonOnly.body.productionResultId)).toEqual([]);
  });

  it('양품이 없던 실적에 LOT 을 골라 양품을 넣으면 그 LOT 이 재공에 잡힌다', async () => {
    const { workOrderId, lots } = await inProcessWorkOrder(10, 10);
    const original = await record(workOrderId, { defectQty: 3 }).expect(201);

    await correct(original.body.productionResultId, { reasonCode: 'REJUDGE', goodQty: 3, defectQty: 0, lotId: Number(lots[0].lot_id) }).expect(201);

    expect(await stock(lots[0].lot_id)).toEqual([3, 0]);
  });

  it('재고 조정으로 재공을 떠난 양까지 줄이려 하면 400 이고 정정본이 서지 않는다', async () => {
    const { workOrderId, lots } = await inProcessWorkOrder(10, 10);
    const lot = lots[0].lot_id;
    const original = await record(workOrderId, allocated([[lot, 10]])).expect(201);
    // 실사 조정 같은 다른 길로 재공에서 7 이 빠졌다 — 정정의 LOT 이력(입고·투입)에는 안 잡힌다.
    await prisma.$transaction((tx) => app.get(InventoryPostingService).post(tx, {
      businessDate: '2026-11-25', occurredAt: new Date('2026-11-25T05:00:00.000Z'), transactionTypeCode: 'INVENTORY_ADJUSTMENT',
      transactionNo: `${fx.prefix}-${fx.run}-ADJ${fx.next()}`, statusCode: 'POSTED', plantId: Number(fx.ids.plant),
      sourceDocumentTypeCode: 'INVENTORY_ADJUSTMENT', sourceDocumentId: 0, idempotencyKey: randomUUID(),
      lines: [{
        itemId: Number(fx.ids.itemX), lotId: Number(lot), qty: 7, uomId: Number(fx.ids.uom), ownershipTypeCode: 'OWNED',
        from: { warehouseId: Number(inProcess.warehouseId), locationId: Number(inProcess.locationId), qualityStatusCode: 'NORMAL', inventoryStatusCode: 'AVAILABLE' },
      }],
    }));

    const response = await correct(original.body.productionResultId, { goodQty: 2 }).expect(400);

    expect(response.body.errors[0]).toMatchObject({ code: 'STATE_LOCKED' });
    expect(response.body.errors[0].message).toContain('재공에 남은 수량(3)');
    expect(await prisma.production_result.count({ where: { work_order_id: workOrderId } })).toBe(1);
    expect(await stock(lot)).toEqual([3, 0]);
  });
});
