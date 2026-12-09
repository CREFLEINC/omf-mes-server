/**
 * 재공 재고 — 재공에 있는 생산 LOT 은 출고 없이 투입 스캔으로 받고 재공에서 뺀다. 그 투입을 취소하면 재공으로 되돌린다(사용자 결정 2026-12-08).
 * 반제품은 `support/in-process-fixture.ts` 의 X(재공에 재고를 잡는 W/O), 받는 쪽은 X 를 BOM 자재로 쓰는 OTH 의 마지막 공정 W/O 다.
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

describe('재공 재고 — 투입 스캔이 재공에서 빼고 취소가 되돌린다 (e2e)', () => {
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
    fx = new FinalCloseFixture(app, prisma, 'INPINP');
    await fx.setup();
    inProcess = await ensureInProcessWarehouse(prisma, fx.wip);
    itemX = fx.wip.ids.itemX;
    // OTH 의 마지막 공정(20)이 X 를 자재로 쓴다 — 별도 W/O 로 만드는 반제품이 다음 품목에 들어가는 모양이다.
    const bom = await prisma.bom.findFirstOrThrow({ where: { bom_code: `${fx.prefix}-BOM-OTH` } });
    if ((await prisma.bom_component.count({ where: { bom_id: bom.bom_id, component_item_id: itemX } })) === 0) {
      await prisma.bom_component.create({ data: {
        bom_id: bom.bom_id, component_item_id: itemX, required_qty: 1, routing_operation_id: fx.wip.operations.oth_20, uom_id: fx.uom, sequence_no: 2,
      } });
    }
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  /** 재공에 `qty` 가 잡힌 X 생산 LOT. */
  async function inProcessLot(qty: number): Promise<{ lotId: bigint; itemId: bigint }> {
    const { workOrderId, lots } = await inProcessWorkOrder(prisma, fx.wip, inProcess, qty, qty);
    await fx.wip.result(workOrderId, lots[0].lot_id, qty, AT(1)).expect(201);
    return { lotId: lots[0].lot_id, itemId: itemX };
  }
  const consumer = async () => (await fx.released('oth_20', 100, 1)).workOrderId;
  const consume = (workOrderId: bigint, lot: { lotId: bigint; itemId: bigint }, qty: number, at = AT(2)) =>
    fx.wip.consumeOnly(workOrderId, lot, qty, at);
  const inProcessQty = async (lotId: bigint): Promise<number> =>
    (await prisma.inventory_balance.findMany({ where: { lot_id: lotId, warehouse_id: inProcess.warehouseId } }))
      .reduce((sum, row) => sum + row.on_hand_qty.toNumber(), 0);
  const ledgerOf = (materialConsumptionId: number) =>
    prisma.inventory_transaction.findMany({
      where: { source_document_type_code: 'MATERIAL_CONSUMPTION', source_document_id: BigInt(materialConsumptionId) },
      include: { inventory_transaction_line: true }, orderBy: { inventory_transaction_id: 'asc' },
    });
  const inputsOf = (workOrderId: bigint) => prisma.material_consumption.count({ where: { work_order_id: workOrderId } });

  it('재공에 있는 생산 LOT 은 출고 없이 받고 재공에서 투입 수량만큼 뺀다', async () => {
    const lot = await inProcessLot(10);
    const workOrderId = await consumer();

    // 18:30Z 는 하노이(+7) 다음 날 01:30 이다 — 영업일은 투입 시각의 공장 현지 날짜다.
    const response = await consume(workOrderId, lot, 6, '2026-11-25T18:30:00.000Z').expect(201);

    expect(await inProcessQty(lot.lotId)).toBe(4);
    const [ledger] = await ledgerOf(response.body.materialConsumptionId);
    expect(ledger).toMatchObject({ transaction_type_code: 'IN_PROCESS_INPUT', transaction_no: response.body.consumptionNo });
    expect(ledger.business_date.toISOString().slice(0, 10)).toBe('2026-11-26');
    expect(ledger.inventory_transaction_line.map((line) => [line.from_location_id, line.to_location_id, line.qty.toNumber()]))
      .toEqual([[inProcess.locationId, null, 6]]);
  });

  it('재공에 남은 것보다 많이 투입하면 400 이고 투입 기록이 서지 않는다', async () => {
    const lot = await inProcessLot(10);
    const workOrderId = await consumer();

    const response = await consume(workOrderId, lot, 11).expect(400);

    expect(response.body.errors[0]).toMatchObject({ field: 'inputQty', code: 'NEGATIVE_BALANCE' });
    expect(response.body.errors[0].message).toContain('재공에 남은 수량(10)');
    expect(await inputsOf(workOrderId)).toBe(0);
    expect(await inProcessQty(lot.lotId)).toBe(10);
  });

  it('두 W/O 가 같은 LOT 을 동시에 투입해도 합이 재공 수량을 넘지 못한다', async () => {
    const lot = await inProcessLot(10);
    const [first, second] = [await consumer(), await consumer()];

    const responses = await Promise.all([consume(first, lot, 6), consume(second, lot, 6)]);

    expect(responses.map((response) => response.status).sort()).toEqual([201, 400]);
    expect(await inProcessQty(lot.lotId)).toBe(4);
  });

  it('재공에 재고가 있어도 생산 LOT 이 아니면 받지 않는다', async () => {
    const workOrderId = await consumer();
    // 구매해 들여온 X 의 자재 LOT 이 (잘못) 재공창고에 놓였다 — 출고 없이 받는 것은 W/O 가 만든 생산 LOT 뿐이다.
    const purchased = await prisma.lot.create({ data: {
      lot_no: `${fx.prefix}-${fx.run}-PX${fx.wip.next()}`, item_id: itemX, lot_type_code: 'MATERIAL', plant_id: fx.wip.ids.plant,
      initial_qty: 10, uom_id: fx.uom, source_type_code: 'GOODS_RECEIPT', source_id: 0, status_code: 'NORMAL', lifecycle_status_code: 'ACTIVE',
    } });
    await fx.stock(purchased.lot_id, 10, inProcess.locationId);

    const response = await consume(workOrderId, { lotId: purchased.lot_id, itemId: itemX }, 5).expect(400);

    expect(response.body.errors[0].message).toContain('이 작업지시로 출고된 자재 LOT 이 아닙니다');
    expect(await inProcessQty(purchased.lot_id)).toBe(10);
  });

  it('재공에 남은 것이 없는 생산 LOT 은 「창고에 넣은 LOT 은 출고해야 한다」로 거절한다', async () => {
    const lot = await inProcessLot(5);
    const workOrderId = await consumer();
    await consume(workOrderId, lot, 5).expect(201);

    const response = await consume(await consumer(), lot, 1).expect(400);

    expect(response.body.errors[0]).toMatchObject({ field: 'lotId', code: 'INVALID' });
    expect(response.body.errors[0].message).toContain('재공에 남은 수량이 없습니다');
  });

  it('이 W/O 로 출고된 LOT 은 재공에 재고가 있어도 출고분으로 받는다 — 재공을 빼지 않는다', async () => {
    const lot = await inProcessLot(10);
    const workOrderId = await consumer();
    await fx.issue(lot.lotId, 4, workOrderId, AT(1, 30));

    const response = await consume(workOrderId, lot, 4).expect(201);

    expect(await inProcessQty(lot.lotId)).toBe(10);
    expect(await ledgerOf(response.body.materialConsumptionId)).toEqual([]);
  });

  it('LOT 단위와 다른 단위로는 재공에서 투입하지 못한다', async () => {
    const lot = await inProcessLot(10);
    const workOrderId = await consumer();
    const other = await prisma.uom.findFirstOrThrow({ where: { uom_id: { not: fx.uom } } });

    const response = await fx.http().post('/api/production/material-consumptions').set('Cookie', fx.cookie)
      .set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.wip.workerNo)
      .send({ workOrderId: Number(workOrderId), itemId: Number(itemX), lotId: Number(lot.lotId), inputQty: 2, uomId: Number(other.uom_id), occurredAt: AT(2) })
      .expect(400);

    expect(response.body.errors[0]).toMatchObject({ field: 'uomId', code: 'INVALID' });
    expect(await inProcessQty(lot.lotId)).toBe(10);
  });

  describe('투입 취소', () => {
    const cancel = (id: number) =>
      fx.http().post(`/api/production/material-consumptions/${id}:cancel`).set('Cookie', fx.cookie)
        .set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.wip.workerNo).send({ reasonCode: 'WRONG_LOT', occurredAt: AT(3) });

    async function openSession(workOrderId: bigint): Promise<void> {
      const terminal = await fx.pop(`S${fx.wip.next()}`, {});
      await prisma.work_session.create({ data: {
        work_order_id: workOrderId, session_no: 1, terminal_id: terminal.terminalId, started_at: new Date(AT(0)),
        status_code: 'RUNNING', idempotency_key: randomUUID(),
      } });
    }

    it('재공에서 뺀 투입을 취소하면 뺀 수량이 재공의 같은 자리로 돌아오고, 다시 투입할 수 있다', async () => {
      const lot = await inProcessLot(10);
      const workOrderId = await consumer();
      await openSession(workOrderId);
      const input = await consume(workOrderId, lot, 6).expect(201);
      expect(await inProcessQty(lot.lotId)).toBe(4);

      await cancel(input.body.materialConsumptionId).expect(200);

      expect(await inProcessQty(lot.lotId)).toBe(10);
      // 원 원장은 그대로 남고, 그것을 가리키는 역원장이 하나 더 선다 — 지우지 않는다.
      const ledgers = await ledgerOf(input.body.materialConsumptionId);
      expect(ledgers).toHaveLength(2);
      expect(ledgers[1].reversal_of_transaction_id).toBe(ledgers[0].inventory_transaction_id);
      expect(ledgers[1].inventory_transaction_line.map((line) => [line.from_location_id, line.to_location_id, line.qty.toNumber()]))
        .toEqual([[null, inProcess.locationId, 6]]);
      await consume(workOrderId, lot, 10, AT(4)).expect(201);
      expect(await inProcessQty(lot.lotId)).toBe(0);
    });

    it('같은 투입을 두 번 취소해도 재공은 한 번만 돌아온다', async () => {
      const lot = await inProcessLot(10);
      const workOrderId = await consumer();
      await openSession(workOrderId);
      const input = await consume(workOrderId, lot, 6).expect(201);
      await cancel(input.body.materialConsumptionId).expect(200);

      await cancel(input.body.materialConsumptionId).expect(409);

      expect(await inProcessQty(lot.lotId)).toBe(10);
      expect(await ledgerOf(input.body.materialConsumptionId)).toHaveLength(2);
    });
  });
});
