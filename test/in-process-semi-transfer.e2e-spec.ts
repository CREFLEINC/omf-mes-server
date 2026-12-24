/**
 * 재공 반제품 이관(사용자 결정 2026-12-21) — 재공에서 바로 투입받고 남은 반제품을 되돌림을 거치지 않고 같은 라인의 다음 W/O 로 넘긴다.
 * 넘겨받은 W/O 에서 또 남으면 그 W/O 도 재공으로 되돌린다. 바탕은 `pop-production-lot-return.e2e-spec.ts` 와 같다 —
 * Q 는 투입 스캔을 쓰고 BOM 자재가 반제품 X(개당 1)다. 만든 W/O 가 X 20 을 재공에 두고, A 가 13 을 받아 10 을 만든다(남는 양 3).
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture, PopTerminal } from './support/final-close-fixture';
import { InProcessPlace, ensureInProcessWarehouse, inProcessWorkOrder } from './support/in-process-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const AT = (hour: number) => `2026-12-21T${String(hour).padStart(2, '0')}:00:00.000Z`;
type Lot = { lotId: bigint; itemId: bigint };
type Row = { lotId: number; [key: string]: unknown };

describe('재공 반제품 이관 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;
  let inProcess: InProcessPlace;
  let pop: PopTerminal;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'SEMITR');
    await fx.setup();
    inProcess = await ensureInProcessWarehouse(prisma, fx.wip);
    await prisma.routing_operation.update({ where: { routing_operation_id: fx.ids.operationQ }, data: { material_input_managed: true } });
    await prisma.bom_component.updateMany({ where: { routing_operation_id: fx.ids.operationQ }, data: { component_item_id: fx.wip.ids.itemX } });
    const processQ = (await prisma.routing_operation.findUniqueOrThrow({ where: { routing_operation_id: fx.ids.operationQ } })).process_id;
    pop = await fx.pop(`ST-${fx.wip.next()}`, { can_return_material: true, can_start_work: true, can_input_material: true }, processQ);
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  /** A(Q W/O)가 재공에서 X 13 을 받아 실적 10 — 남는 양 3, 재공에 X 7 이 남는다. B 는 같은 라인의 다음 Q W/O(배포 · 시작 전). */
  async function setUp() {
    const { workOrderId: maker, lots } = await inProcessWorkOrder(prisma, fx.wip, inProcess, 20, 20);
    await fx.wip.result(maker, lots[0].lot_id, 20, AT(0)).expect(201);
    const lot: Lot = { lotId: lots[0].lot_id, itemId: fx.wip.ids.itemX };
    const a = await fx.released('q_10', 10, 1);
    await fx.wip.consumeOnly(a.workOrderId, lot, 13, AT(1)).expect(201);
    await fx.result(a.workOrderId, a.slots[0].lot_id, 10, AT(2)).expect(201);
    const b = await fx.released('q_10', 10, 1);
    await prisma.work_order.update({ where: { work_order_id: b.workOrderId }, data: { status_code: 'RELEASED' } });
    return { a: a.workOrderId, b: b.workOrderId, bSlot: b.slots[0].lot_id, lot };
  }
  const adjust = (workOrderId: bigint, body: Record<string, unknown>) =>
    fx.asPop(fx.http().post(`/api/production/work-orders/${workOrderId}/close-adjustments`), pop).set('Idempotency-Key', randomUUID()).send(body);
  const cancel = (workOrderId: bigint, id: number) =>
    fx.asPop(fx.http().post(`/api/production/work-orders/${workOrderId}/close-adjustments/${id}:cancel`), pop).set('Idempotency-Key', randomUUID()).send();
  const transfer = (from: bigint, to: bigint, lot: Lot, qty: number) => adjust(from, { kind: 'TRANSFER', lotId: Number(lot.lotId), qty, toWorkOrderId: Number(to) });
  const giveBack = (workOrderId: bigint, lot: Lot, qty: number) =>
    adjust(workOrderId, { kind: 'PRODUCTION_LOT_RETURN', lotId: Number(lot.lotId), qty, destination: 'IN_PROCESS' });
  const rowOf = async (workOrderId: bigint, lot: Lot): Promise<Row> => {
    const { body } = await fx.http().get(`/api/production/work-orders/${workOrderId}/issued-lots`).set('Cookie', fx.cookie).expect(200);
    expect(contractValidator('production-02생산실행.json', 'GET /production/work-orders/{workOrderId}/issued-lots')(body)).toBe(true);
    return (body.items as Row[]).find((row) => row.lotId === Number(lot.lotId)) as Row;
  };
  const inProcessStock = async (lot: Lot) => (await prisma.inventory_balance.findMany({ where: { lot_id: lot.lotId, location_id: inProcess.locationId } }))
    .reduce((sum, row) => sum + row.on_hand_qty.toNumber(), 0);
  const materialOf = async (workOrderId: bigint) => (await fx.preview(workOrderId).expect(200)).body.materials[0];

  it('재공에서 바로 투입받은 반제품의 남은 양을 같은 라인의 다음 W/O 로 이관한다 — 재공 재고는 움직이지 않고, 받은 W/O 도 되돌림 칸을 싣는다', async () => {
    const { a, b, lot } = await setUp();

    const { body } = await transfer(a, b, lot, 3).expect(201);

    expect(body).toMatchObject({ kind: 'TRANSFER', qty: 3, toWorkOrderId: Number(b), terminalKindCode: 'POP' });
    expect(await inProcessStock(lot)).toBe(7);
    expect(await rowOf(a, lot)).toMatchObject({ transferredOutQty: 3, remainingQty: 10, productionLotReturnableQty: 10 });
    expect(await rowOf(b, lot)).toMatchObject({ lotTypeCode: 'PRODUCTION', transferredInQty: 3, remainingQty: 3, productionLotReturnableQty: 3 });
  });

  it('이관 받은 W/O 가 작업을 시작하면 반제품이 자동 투입되고 재공에서 다시 빠지지 않는다 — 최종 마감 대조는 보낸 W/O 10 · 받은 W/O 3', async () => {
    const { a, b, bSlot, lot } = await setUp();
    await transfer(a, b, lot, 3).expect(201);

    await fx.asPop(fx.http().post('/api/production/work-sessions').set('Idempotency-Key', randomUUID()), pop)
      .send({ workOrderId: Number(b), startedAt: AT(3) }).expect(201);
    await fx.result(b, bSlot, 3, AT(4)).expect(201);

    const inputs = await prisma.material_consumption.findMany({ where: { work_order_id: b, lot_id: lot.lotId } });
    expect(inputs.map((row) => [row.input_path_code, row.input_qty.toNumber()])).toEqual([['TRANSFER', 3]]);
    expect(await inProcessStock(lot)).toBe(7);
    expect(await materialOf(a)).toMatchObject({ actualQty: 10, judgement: 'MATCH' });
    expect(await materialOf(b)).toMatchObject({ actualQty: 3, judgement: 'MATCH' });
  });

  it('일부를 이관한 LOT 의 투입은 취소되지 않는다 — 이관을 취소하면 투입도 취소되고 재공이 한 번만 늘어난다', async () => {
    const { a, b, lot } = await setUp();
    const input = await prisma.material_consumption.findFirstOrThrow({ where: { work_order_id: a, lot_id: lot.lotId } });
    await prisma.work_order.update({ where: { work_order_id: a }, data: { status_code: 'RELEASED' } });
    await fx.asPop(fx.http().post('/api/production/work-sessions').set('Idempotency-Key', randomUUID()), pop)
      .send({ workOrderId: Number(a), startedAt: AT(3) }).expect(201);
    const undo = () => fx.asPop(fx.http().post(`/api/production/material-consumptions/${input.material_consumption_id}:cancel`).set('Idempotency-Key', randomUUID()), pop)
      .send({ reasonCode: 'WRONG_LOT', occurredAt: AT(4) });
    const sent = (await transfer(a, b, lot, 3).expect(201)).body.adjustmentId as number;

    expect((await undo().expect(409)).body.message).toBe('다른 W/O로 이관한 자재입니다. 이관을 먼저 취소하세요.');
    expect(await inProcessStock(lot)).toBe(7);

    await cancel(a, sent).expect(200);
    await undo().expect(200);
    expect(await inProcessStock(lot)).toBe(20);
  });

  it('되돌림과 이관은 남은 양을 나눠 쓴다 — 넘으면 409 이고 상한은 서로 뺀 값이다', async () => {
    const { a, b, lot } = await setUp();
    await giveBack(a, lot, 2).expect(201);

    expect((await transfer(a, b, lot, 12).expect(409)).body.meta).toEqual({ availableQty: 11 });
    await transfer(a, b, lot, 1).expect(201);

    expect((await giveBack(a, lot, 11).expect(409)).body.meta).toEqual({ availableQty: 10 });
    expect(await rowOf(a, lot)).toMatchObject({ productionLotReturnableQty: 10 });
  });

  it('받은 W/O 는 남은 반제품을 재공으로 되돌리고, 그 뒤 보낸 W/O 는 이관을 취소하지 못한다 · 되돌림을 취소하면 이관도 취소되고 보낸 W/O 가 다시 되돌린다', async () => {
    const { a, b, lot } = await setUp();
    const sent = (await transfer(a, b, lot, 3).expect(201)).body.adjustmentId as number;

    const back = (await giveBack(b, lot, 1).expect(201)).body.adjustmentId as number;
    expect(await inProcessStock(lot)).toBe(8);
    expect((await cancel(a, sent).expect(409)).body.code).toBe('TRANSFER_IN_USE');

    await cancel(b, back).expect(200);
    await cancel(a, sent).expect(200);
    expect(await inProcessStock(lot)).toBe(7);
    expect(await rowOf(a, lot)).toMatchObject({ transferredOutQty: 0, productionLotReturnableQty: 13 });
  });
});
