/**
 * 재공 재고 — 재공에서 바로 투입받고 쓰지 않은 반제품을 소모 조정(남은 생산 LOT 되돌림)으로 재고에 되돌린다(사용자 결정 2026-12-09).
 * 기본 도착지는 그 LOT 을 만든 W/O 의 생산품 입고 위치(제품 입고 전표), 고르면 재공이다. 되돌린 양은 실제 소모·계보에서 빠진다.
 * 바탕은 `in-process-final-close.e2e-spec.ts` 와 같다 — 받는 쪽 Q 는 투입 스캔을 쓰고 BOM 자재가 반제품 X(개당 1)다.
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

describe('재공 재고 — 남은 생산 LOT 되돌림 (e2e)', () => {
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
    fx = new FinalCloseFixture(app, prisma, 'INPRET');
    await fx.setup();
    inProcess = await ensureInProcessWarehouse(prisma, fx.wip);
    itemX = fx.wip.ids.itemX;
    await prisma.routing_operation.update({ where: { routing_operation_id: fx.ids.operationQ }, data: { material_input_managed: true } });
    await prisma.bom_component.updateMany({ where: { routing_operation_id: fx.ids.operationQ }, data: { component_item_id: itemX } });
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  type Lot = { lotId: bigint; itemId: bigint };
  /** 재공에 `qty` 가 잡힌 X 생산 LOT — 만든 W/O 의 생산품 입고 위치는 바탕의 일반 창고 위치다. */
  async function inProcessLot(qty: number): Promise<Lot> {
    const { workOrderId, lots } = await inProcessWorkOrder(prisma, fx.wip, inProcess, qty, qty);
    await fx.wip.result(workOrderId, lots[0].lot_id, qty, AT(0)).expect(201);
    return { lotId: lots[0].lot_id, itemId: itemX };
  }
  const consumer = async () => {
    const { workOrderId, slots } = await fx.released('q_10', 10, 1);
    return { workOrderId, product: slots[0].lot_id };
  };
  const consume = (workOrderId: bigint, lot: Lot, qty: number, at = AT(1)) => fx.wip.consumeOnly(workOrderId, lot, qty, at);
  /** 도착지 기본값은 이 파일에서만 재공이다 — 창고로 넣는 시험은 도착지를 비워(`null`) 서버 기본값을 탄다. */
  const giveBack = (workOrderId: bigint, lot: Lot, qty: number, destination: 'WAREHOUSE' | 'IN_PROCESS' | null = 'IN_PROCESS') =>
    fx.http().post(`/api/production/work-orders/${workOrderId}/close-adjustments`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
      .send({ kind: 'PRODUCTION_LOT_RETURN', lotId: Number(lot.lotId), qty, ...(destination === null ? {} : { destination }) });
  const cancel = (workOrderId: bigint, id: number) =>
    fx.http().post(`/api/production/work-orders/${workOrderId}/close-adjustments/${id}:cancel`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).send();
  const material = async (workOrderId: bigint) => (await fx.preview(workOrderId).expect(200)).body.materials[0];
  /** 그 LOT 의 재고를 [재공, 창고(생산품 입고 위치)] 로. */
  async function stockOf(lotId: bigint): Promise<[number, number]> {
    const rows = await prisma.inventory_balance.findMany({ where: { lot_id: lotId } });
    const at = (locationId: bigint) => rows.filter((row) => row.location_id === locationId).reduce((sum, row) => sum + row.on_hand_qty.toNumber(), 0);
    return [at(inProcess.locationId), at(fx.wip.ids.location)];
  }
  const ledgerOf = (adjustmentId: number) => prisma.inventory_transaction.findMany({
    where: { source_document_type_code: 'WORK_ORDER_CLOSE_ADJUSTMENT', source_document_id: BigInt(adjustmentId) },
    include: { inventory_transaction_line: true }, orderBy: { inventory_transaction_id: 'asc' },
  });

  it('도착지를 보내지 않으면 그 LOT 을 만든 W/O 의 생산품 입고 위치로 제품 입고되고, 그만큼 실제 소모에서 빠진다', async () => {
    const lot = await inProcessLot(13);
    const { workOrderId, product } = await consumer();
    await consume(workOrderId, lot, 13).expect(201);
    await fx.result(workOrderId, product, 10, AT(5)).expect(201);
    expect((await fx.close(workOrderId)).status).toBe(200);

    const place = await prisma.location.update({ where: { location_id: fx.wip.ids.location }, data: { alias_name: '되돌림A열' } });
    const created = await giveBack(workOrderId, lot, 3, null).expect(201);

    // 위치 칸은 재공이 아니라 제품 입고 전표의 위치다.
    expect(created.body).toMatchObject({
      kind: 'PRODUCTION_LOT_RETURN', qty: 3, destination: 'WAREHOUSE', stockLocationCode: place.location_code, stockLocationAliasName: '되돌림A열',
    });
    expect(await stockOf(lot.lotId)).toEqual([0, 3]);
    // 재공으로 돌아온 원장(원천 = 이 조정) 다음에, 재공에서 창고로 옮긴 제품 입고 전표(원천 = 이 조정 · 적치 지시 없음)가 선다.
    const [ledger] = await ledgerOf(created.body.adjustmentId);
    expect(ledger.inventory_transaction_line.map((line) => [line.from_location_id, line.to_location_id, line.qty.toNumber()]))
      .toEqual([[null, inProcess.locationId, 3]]);
    const receipt = await prisma.goods_receipt.findFirstOrThrow({
      where: { source_document_type_code: 'WORK_ORDER_CLOSE_ADJUSTMENT', source_document_id: BigInt(created.body.adjustmentId) },
      include: { goods_receipt_line: true },
    });
    expect(receipt).toMatchObject({ receipt_type_code: 'PRODUCT', goods_receipt_no: created.body.goodsReceiptNo });
    expect(receipt.goods_receipt_line.map((line) => [line.lot_id, line.receipt_qty.toNumber(), line.destination_location_id])).toEqual([[lot.lotId, 3, fx.wip.ids.location]]);
    const moved = await prisma.inventory_transaction_line.findFirstOrThrow({ where: { inventory_transaction_line_id: receipt.goods_receipt_line[0].inventory_transaction_line_id as bigint } });
    expect([moved.from_location_id, moved.to_location_id, moved.qty.toNumber()]).toEqual([inProcess.locationId, fx.wip.ids.location, 3]);
    expect(await prisma.putaway_task.count({ where: { goods_receipt_line_id: receipt.goods_receipt_line[0].goods_receipt_line_id } })).toBe(0);

    expect(await material(workOrderId)).toMatchObject({ issuedQty: 13, returnedQty: 3, actualQty: 10, diffQty: 0, judgement: 'MATCH' });
    expect((await fx.finalize(workOrderId)).status).toBe(200);
    expect((await fx.matches(workOrderId)).map(([target, source, qty]) => [target, source, qty])).toEqual([[product, lot.lotId, 10]]);
  });

  it('창고로 넣은 되돌림은 재공에 그만큼 없어 취소하지 못하고, 생산품 입고 위치가 없는 W/O 의 LOT 은 창고로 넣지 못한다', async () => {
    const lot = await inProcessLot(13);
    const { workOrderId } = await consumer();
    await consume(workOrderId, lot, 13).expect(201);
    const stored = await giveBack(workOrderId, lot, 3, 'WAREHOUSE').expect(201);

    const refused = await cancel(workOrderId, stored.body.adjustmentId).expect(409);
    expect(refused.body.code).toBe('STATE_LOCKED');
    expect(await stockOf(lot.lotId)).toEqual([0, 3]);
    expect((await material(workOrderId)).actualQty).toBe(10);

    const source = await prisma.lot.findUniqueOrThrow({ where: { lot_id: lot.lotId } });
    await prisma.work_order.update({ where: { work_order_id: source.source_id }, data: { default_fg_location_id: null } });
    const noPlace = await giveBack(workOrderId, lot, 1, 'WAREHOUSE').expect(400);
    expect(noPlace.body.errors[0]).toMatchObject({ field: 'destination', code: 'INVALID' });
    await giveBack(workOrderId, lot, 1).expect(201);
    expect(await stockOf(lot.lotId)).toEqual([1, 3]);
  });

  it('도착지를 재공으로 고르면 그만큼 실제 소모에서 빠지고 재공 재고로 돌아가, 최종 마감되고 다른 W/O 가 다시 투입할 수 있다', async () => {
    const lot = await inProcessLot(13);
    const { workOrderId, product } = await consumer();
    await consume(workOrderId, lot, 13).expect(201);
    await fx.result(workOrderId, product, 10, AT(5)).expect(201);
    expect((await fx.close(workOrderId)).status).toBe(200);
    expect(await material(workOrderId)).toMatchObject({ issuedQty: 13, actualQty: 13, diffQty: 3, judgement: 'SURPLUS' });
    expect((await fx.finalize(workOrderId)).status).toBe(409);

    const created = await giveBack(workOrderId, lot, 3).expect(201);

    expect(created.body).toMatchObject({ kind: 'PRODUCTION_LOT_RETURN', qty: 3, destination: 'IN_PROCESS' });
    expect(created.body.goodsReceiptNo).toBeUndefined();
    expect(await stockOf(lot.lotId)).toEqual([3, 0]);
    // 원장의 원천은 이 조정 기록이다 — 입고 전표는 만들지 않는다(창고에 넣는 것은 사람이 하는 제품 입고다).
    const [ledger] = await ledgerOf(created.body.adjustmentId);
    expect(ledger.transaction_type_code).toBe('CLOSE_PRODUCTION_LOT_RETURN');
    expect(ledger.inventory_transaction_line.map((line) => [line.from_location_id, line.to_location_id, line.qty.toNumber()]))
      .toEqual([[null, inProcess.locationId, 3]]);
    expect(await prisma.goods_receipt_line.count({ where: { lot_id: lot.lotId } })).toBe(0);

    expect(await material(workOrderId)).toMatchObject({ issuedQty: 13, returnedQty: 3, actualQty: 10, diffQty: 0, judgement: 'MATCH' });
    expect((await fx.finalize(workOrderId)).status).toBe(200);
    expect((await fx.matches(workOrderId)).map(([target, source, qty]) => [target, source, qty])).toEqual([[product, lot.lotId, 10]]);
    await consume((await consumer()).workOrderId, lot, 3, AT(6)).expect(201);
    expect(await stockOf(lot.lotId)).toEqual([0, 0]);
  });

  it('재공에서 투입받은 양에서 이미 되돌린 양을 뺀 만큼까지만 되돌릴 수 있다', async () => {
    const lot = await inProcessLot(10);
    const { workOrderId } = await consumer();
    await consume(workOrderId, lot, 5).expect(201);

    const over = await giveBack(workOrderId, lot, 6).expect(409);
    expect(over.body).toMatchObject({ code: 'QTY_EXCEEDED', meta: { availableQty: 5 } });
    expect(await stockOf(lot.lotId)).toEqual([5, 0]);

    await giveBack(workOrderId, lot, 3).expect(201);
    const again = await giveBack(workOrderId, lot, 3).expect(409);
    expect(again.body.meta).toEqual({ availableQty: 2 });
    expect(await stockOf(lot.lotId)).toEqual([8, 0]);
  });

  it('되돌림을 취소하면 재고와 실제 소모가 원래대로 돌아가고, 되돌린 재고가 재공을 떠났으면 취소하지 못한다', async () => {
    const lot = await inProcessLot(13);
    const { workOrderId } = await consumer();
    await consume(workOrderId, lot, 13).expect(201);
    const kept = await giveBack(workOrderId, lot, 3).expect(201);
    expect((await material(workOrderId)).actualQty).toBe(10);

    await cancel(workOrderId, kept.body.adjustmentId).expect(200);

    expect(await stockOf(lot.lotId)).toEqual([0, 0]);
    expect((await material(workOrderId)).actualQty).toBe(13);
    // 원 원장은 그대로 남고 그것을 가리키는 역원장이 하나 더 선다.
    const ledgers = await ledgerOf(kept.body.adjustmentId);
    expect(ledgers).toHaveLength(2);
    expect(ledgers[1].reversal_of_transaction_id).toBe(ledgers[0].inventory_transaction_id);

    // 되돌린 3 을 다른 W/O 가 투입해 갔다 — 취소하면 그 3 이 두 W/O 에 다 쓰인 것이 된다.
    const moved = await giveBack(workOrderId, lot, 3).expect(201);
    await consume((await consumer()).workOrderId, lot, 3, AT(2)).expect(201);
    const refused = await cancel(workOrderId, moved.body.adjustmentId).expect(409);
    expect(refused.body.code).toBe('STATE_LOCKED');
    expect(refused.body.message).toContain('재공에 남은 수량(0)');
    expect((await material(workOrderId)).actualQty).toBe(10);
  });

  it('구매 자재 LOT 과, 이 W/O 가 재공에서 투입받지 않은 생산 LOT 에는 쓸 수 없다', async () => {
    const { workOrderId } = await consumer();
    const purchased = await fx.issuedLot(workOrderId, 5, AT(1));
    const untouched = await inProcessLot(5);

    const material400 = await giveBack(workOrderId, purchased, 1).expect(400);
    expect(material400.body.errors[0]).toMatchObject({ field: 'lotId', code: 'INVALID' });
    expect(material400.body.errors[0].message).toContain('생산 LOT 이 아닙니다');
    const untouched400 = await giveBack(workOrderId, untouched, 1).expect(400);
    expect(untouched400.body.errors[0].message).toBe('이 W/O 가 재공에서 바로 투입받거나 이관으로 받은 LOT 이 아닙니다');
    expect(await stockOf(untouched.lotId)).toEqual([5, 0]);
  });

  it('되돌린 기록이 있는 투입은, 취소하면 투입받은 양이 되돌린 양보다 작아질 때 취소하지 못한다', async () => {
    const lot = await inProcessLot(10);
    const { workOrderId } = await consumer();
    const terminal = await fx.pop(`S${fx.wip.next()}`, {});
    await prisma.work_session.create({ data: {
      work_order_id: workOrderId, session_no: 1, terminal_id: terminal.terminalId, started_at: new Date(AT(0)), status_code: 'RUNNING', idempotency_key: randomUUID(),
    } });
    const input = await consume(workOrderId, lot, 10).expect(201);
    const kept = await giveBack(workOrderId, lot, 3).expect(201);
    const cancelInput = () => fx.http().post(`/api/production/material-consumptions/${input.body.materialConsumptionId}:cancel`).set('Cookie', fx.cookie)
      .set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.wip.workerNo).send({ reasonCode: 'WRONG_QTY', occurredAt: AT(2) });

    const refused = await cancelInput().expect(409);
    expect(refused.body.code).toBe('STATE_LOCKED');
    expect(await stockOf(lot.lotId)).toEqual([3, 0]);

    await cancel(workOrderId, kept.body.adjustmentId).expect(200);
    await cancelInput().expect(200);
    expect(await stockOf(lot.lotId)).toEqual([10, 0]);
  });
});
