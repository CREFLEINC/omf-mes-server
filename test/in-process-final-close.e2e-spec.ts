/**
 * 재공 재고 — 재공에서 바로 투입받은 양은 최종 마감이 «이 W/O 로 나간 양»으로 센다: 실제 소모이고 계보의 재료다(사용자 결정 2026-12-08).
 * 받는 쪽은 Q(공정 하나)다 — 이 시험의 바탕에서는 투입 스캔을 쓰고 BOM 자재가 반제품 X(개당 1)다. X 는 재공에 재고를 잡는 W/O 가 만든다.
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

describe('재공 재고 — 최종 마감이 재공 투입을 소모·계보로 센다 (e2e)', () => {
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
    fx = new FinalCloseFixture(app, prisma, 'INPFIN');
    await fx.setup();
    inProcess = await ensureInProcessWarehouse(prisma, fx.wip);
    itemX = fx.wip.ids.itemX;
    await prisma.routing_operation.update({ where: { routing_operation_id: fx.ids.operationQ }, data: { material_input_managed: true } });
    await prisma.bom_component.updateMany({ where: { routing_operation_id: fx.ids.operationQ }, data: { component_item_id: itemX } });
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  /** 재공에 `qty` 가 잡힌 X 생산 LOT. */
  async function inProcessLot(qty: number): Promise<{ lotId: bigint; itemId: bigint }> {
    const { workOrderId, lots } = await inProcessWorkOrder(prisma, fx.wip, inProcess, qty, qty);
    await fx.wip.result(workOrderId, lots[0].lot_id, qty, AT(0)).expect(201);
    return { lotId: lots[0].lot_id, itemId: itemX };
  }
  /** Q W/O(생산 LOT 하나 · 지시 10) — 실적 10 을 올리고 POP 마감한다. 투입은 시험이 정한다. */
  async function consumer() {
    const { workOrderId, slots } = await fx.released('q_10', 10, 1);
    return { workOrderId, product: slots[0].lot_id };
  }
  async function produceAndClose(workOrderId: bigint, product: bigint): Promise<void> {
    await fx.result(workOrderId, product, 10, AT(5)).expect(201);
    expect((await fx.close(workOrderId)).status).toBe(200);
  }
  const consume = (workOrderId: bigint, lot: { lotId: bigint; itemId: bigint }, qty: number, at = AT(1)) => fx.wip.consumeOnly(workOrderId, lot, qty, at);
  const material = async (workOrderId: bigint) => (await fx.preview(workOrderId).expect(200)).body.materials[0];

  it('재공에서 투입한 양이 실제 소모로 세어져 최종 마감되고, 계보가 그 반제품 LOT 을 잇는다', async () => {
    const lot = await inProcessLot(10);
    const { workOrderId, product } = await consumer();
    await consume(workOrderId, lot, 10).expect(201);
    await produceAndClose(workOrderId, product);

    expect(await material(workOrderId)).toMatchObject({ itemId: Number(itemX), expectedQty: 10, issuedQty: 10, actualQty: 10, diffQty: 0, judgement: 'MATCH' });
    // W/O 출고 LOT 목록에도 그 LOT 이 나간 양과 함께 선다 — 투입 스캔이 있어 투입 확인 대상이 아니다.
    const issued = await fx.http().get(`/api/production/work-orders/${workOrderId}/issued-lots`).set('Cookie', fx.cookie).expect(200);
    expect(issued.body.items).toEqual([expect.objectContaining({ lotId: Number(lot.lotId), issuedQty: 10, inputState: 'SCANNED' })]);

    expect((await fx.finalize(workOrderId)).status).toBe(200);
    expect((await fx.matches(workOrderId)).map(([target, source, qty]) => [target, source, qty])).toEqual([[product, lot.lotId, 10]]);
  });

  it('투입이 실적보다 모자라면 부족으로 막히고, 모자란 만큼 더 투입하면 최종 마감된다', async () => {
    const lot = await inProcessLot(10);
    const { workOrderId, product } = await consumer();
    await consume(workOrderId, lot, 6).expect(201);
    await produceAndClose(workOrderId, product);

    const blocked = await fx.finalize(workOrderId);
    expect(blocked.status).toBe(409);
    expect(blocked.body.meta).toEqual({ reasons: [{ code: 'CONSUMPTION_MISMATCH', items: [{ itemId: Number(itemX), diffQty: -4, judgement: 'SHORTAGE' }] }] });

    await consume(workOrderId, lot, 4, AT(6)).expect(201);
    expect((await fx.finalize(workOrderId)).status).toBe(200);
    expect((await fx.matches(workOrderId)).map(([target, source, qty]) => [target, source, qty])).toEqual([[product, lot.lotId, 10]]);
  });

  it('취소한 재공 투입은 소모로 세지 않는다', async () => {
    const lot = await inProcessLot(20);
    const { workOrderId, product } = await consumer();
    const terminal = await fx.pop(`S${fx.wip.next()}`, {});
    const session = await prisma.work_session.create({ data: {
      work_order_id: workOrderId, session_no: 1, terminal_id: terminal.terminalId, started_at: new Date(AT(0)), status_code: 'RUNNING', idempotency_key: randomUUID(),
    } });
    const wrong = await consume(workOrderId, lot, 10).expect(201);
    await fx.http().post(`/api/production/material-consumptions/${wrong.body.materialConsumptionId}:cancel`).set('Cookie', fx.cookie)
      .set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.wip.workerNo).send({ reasonCode: 'WRONG_QTY', occurredAt: AT(2) }).expect(200);
    await consume(workOrderId, lot, 10, AT(3)).expect(201);
    await prisma.work_session.update({ where: { work_session_id: session.work_session_id }, data: { status_code: 'ENDED', ended_at: new Date(AT(4)) } });
    await produceAndClose(workOrderId, product);

    expect(await material(workOrderId)).toMatchObject({ issuedQty: 10, actualQty: 10, judgement: 'MATCH' });
    expect((await fx.finalize(workOrderId)).status).toBe(200);
  });
});
