/**
 * 재공 재고 — 최종 마감에서 모자란 반제품 소모를 「채움」으로 푼다(사용자 결정 2026-12-09). 채움은 생산 LOT 도 받고, 그 LOT 의 재고를
 * 재공이든 창고든 있는 자리에서 줄인다. 받는 쪽 Q(공정 하나)는 BOM 자재가 반제품 X(개당 1)다 — 시험마다 투입 스캔 사용 여부를 정한다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture } from './support/final-close-fixture';
import { InProcessPlace, ensureInProcessWarehouse, inProcessWorkOrder } from './support/in-process-fixture';

const AT = (hour: number) => `2026-11-25T${String(hour).padStart(2, '0')}:00:00.000Z`;

describe('재공 재고 — 모자란 반제품 소모를 채움으로 푼다 (e2e)', () => {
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
    fx = new FinalCloseFixture(app, prisma, 'INPFIL', ['W-01-10', 'P-02-06']);
    await fx.setup();
    inProcess = await ensureInProcessWarehouse(prisma, fx.wip);
    itemX = fx.wip.ids.itemX;
    await prisma.bom_component.updateMany({ where: { routing_operation_id: fx.ids.operationQ }, data: { component_item_id: itemX } });
  }, 120_000);

  // 스캔을 쓰지 않는 공정은 재공의 X 를 먼저 만든 LOT 부터 뺀다 — 앞 시험이 남긴 X 를 비운다.
  beforeEach(async () => {
    await prisma.inventory_balance.updateMany({ where: { item_id: itemX, warehouse_id: inProcess.warehouseId }, data: { on_hand_qty: 0 } });
  });

  afterAll(async () => {
    await app.close();
  });

  const scan = (managed: boolean) => prisma.routing_operation.update({ where: { routing_operation_id: fx.ids.operationQ }, data: { material_input_managed: managed } });
  async function semiProduct(qty: number): Promise<bigint> {
    const { workOrderId, lots } = await inProcessWorkOrder(prisma, fx.wip, inProcess, qty, qty);
    await fx.wip.result(workOrderId, lots[0].lot_id, qty, AT(0)).expect(201);
    return lots[0].lot_id;
  }
  /** Q W/O(지시 10)에 실적 10 을 올리고 POP 마감한다. */
  async function producedConsumer() {
    const { workOrderId, slots } = await fx.released('q_10', 10, 1);
    await fx.result(workOrderId, slots[0].lot_id, 10, AT(2)).expect(201);
    expect((await fx.close(workOrderId)).status).toBe(200);
    return { workOrderId, product: slots[0].lot_id };
  }
  const fill = (workOrderId: bigint, lotId: bigint, qty: number) =>
    fx.http().post(`/api/production/work-orders/${workOrderId}/close-adjustments`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
      .send({ kind: 'FILL', lotId: Number(lotId), qty });
  /** 그 LOT 의 재고를 [재공, 창고] 로. */
  async function stockOf(lotId: bigint): Promise<[number, number]> {
    const rows = await prisma.inventory_balance.findMany({ where: { lot_id: lotId } });
    const sum = (inside: boolean) => rows.filter((row) => (row.warehouse_id === inProcess.warehouseId) === inside).reduce((total, row) => total + row.on_hand_qty.toNumber(), 0);
    return [sum(true), sum(false)];
  }
  const material = async (workOrderId: bigint) => (await fx.preview(workOrderId).expect(200)).body.materials[0];

  it('스캔을 쓰지 않는 공정에서 재공이 모자라 막힌 최종 마감을, 나중에 재공에 들어온 반제품으로 채워 푼다', async () => {
    await scan(false);
    const early = await semiProduct(6);
    const { workOrderId, product } = await producedConsumer();
    expect(await material(workOrderId)).toMatchObject({ issuedQty: 6, actualQty: 6, diffQty: -4, judgement: 'SHORTAGE' });
    const late = await semiProduct(4);

    const created = await fill(workOrderId, late, 4).expect(201);

    expect(created.body).toMatchObject({ kind: 'FILL', qty: 4, stockPosted: true });
    expect(await stockOf(late)).toEqual([0, 0]);
    expect(await material(workOrderId)).toMatchObject({ issuedQty: 6, filledQty: 4, actualQty: 10, judgement: 'MATCH' });
    expect((await fx.finalize(workOrderId)).status).toBe(200);
    expect((await fx.matches(workOrderId)).map(([target, source, qty]) => [target, source, qty])).toEqual([[product, early, 6], [product, late, 4]]);
  });

  it('창고에 넣어 버려 투입 스캔을 못 받은 반제품은, 창고 재고에서 채워 최종 마감한다', async () => {
    await scan(true);
    const lot = await semiProduct(10);
    await fx.wip.complete(lot, AT(0)).expect(200);
    // 사람이 반제품을 창고(생산품 입고 위치)에 넣었다 — 재공을 떠났으므로 출고 없이는 투입 스캔을 받지 못한다.
    const store = await prisma.location.findUniqueOrThrow({ where: { location_id: fx.wip.ids.location } });
    await fx.http().post('/api/logistics/goods-receipts').set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).send({
      receiptTypeCode: 'PRODUCT', plantId: Number(fx.wip.ids.plant), warehouseId: Number(store.warehouse_id), receiptDatetime: AT(1), businessDate: '2026-11-25',
      lines: [{
        itemId: Number(itemX), lotId: Number(lot), receiptQty: 10, uomId: Number(fx.uom),
        qualityStatusCode: 'NORMAL', inventoryStatusCode: 'AVAILABLE', destinationLocationId: Number(fx.wip.ids.location),
      }],
    }).expect(201);
    expect(await stockOf(lot)).toEqual([0, 10]);
    const { workOrderId, product } = await producedConsumer();
    await fx.wip.consumeOnly(workOrderId, { lotId: lot, itemId: itemX }, 10, AT(3)).expect(400);
    expect((await fx.finalize(workOrderId)).status).toBe(409);

    await fill(workOrderId, lot, 10).expect(201);

    expect(await stockOf(lot)).toEqual([0, 0]);
    expect((await fx.finalize(workOrderId)).status).toBe(200);
    expect((await fx.matches(workOrderId)).map(([target, source, qty]) => [target, source, qty])).toEqual([[product, lot, 10]]);
  });

  it('채운 뒤 실적을 정정해도 채운 양을 재공에서 한 번 더 빼지 않는다', async () => {
    await scan(false);
    const early = await semiProduct(6);
    const { workOrderId } = await fx.released('q_10', 10, 1);
    const [slot] = await fx.wip.slots(workOrderId);
    const original = await fx.result(workOrderId, slot.lot_id, 10, AT(2)).expect(201);
    const late = await semiProduct(8);
    await fill(workOrderId, late, 4).expect(201);
    expect([await stockOf(early), await stockOf(late)]).toEqual([[0, 0], [4, 0]]);

    // 같은 수량으로 정정 — 기대 10, 받은 양 6(자동) + 4(채움)이라 더 뺄 것이 없다.
    await fx.http().post(`/api/production/production-results/${original.body.productionResultId}:correct`).set('Cookie', fx.cookie)
      .set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.wip.workerNo).send({ reasonCode: 'ACTUAL_QTY_DIFF', note: '사유만' }).expect(201);

    expect(await stockOf(late)).toEqual([4, 0]);
    expect(await material(workOrderId)).toMatchObject({ issuedQty: 6, filledQty: 4, actualQty: 10, judgement: 'MATCH' });
  });

  it.each([['한 건씩', false], ['일괄 등록끼리', true]])('모자란 양을 다른 LOT 두 개로 동시에 채워도 모자란 만큼만 채운다 — %s', async (_name, batch) => {
    await scan(false);
    for (let round = 0; round < 3; round += 1) {
      const { workOrderId } = await producedConsumer();
      const [one, other] = [await semiProduct(10), await semiProduct(10)];
      const add = (lotId: bigint) => (batch
        ? fx.http().post(`/api/production/work-orders/${workOrderId}/close-adjustments:batch`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
          .send({ items: [{ kind: 'FILL', lotId: Number(lotId), qty: 10 }] })
        : fill(workOrderId, lotId, 10));

      const answers = await Promise.all([add(one), add(other)]);

      expect(answers.map((answer) => answer.status).sort()).toEqual([201, 409]);
      expect(await material(workOrderId)).toMatchObject({ filledQty: 10, judgement: 'MATCH' });
      await prisma.inventory_balance.updateMany({ where: { lot_id: { in: [one, other] } }, data: { on_hand_qty: 0 } });
    }
  });
});
