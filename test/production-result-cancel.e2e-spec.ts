/**
 * 실적 취소(사용자 결정 2026-12-21) — `POST /production/production-results/{productionResultId}:cancel` 은 원본을 지우지 않고
 * 다섯 수량이 모두 0 인 정정 행을 덧붙인다. 누계·LOT 수량·재공 재고·자동 차감이 실적 전으로 돌아가고, 입고 전 LOT 만 받는다.
 * 픽스처: X(공정 x_10 · P10) · Q(공정 q_10 · 투입 스캔 끔 · BOM 자재를 X 로 바꿔 재공에서 자동 차감).
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { liveAllocatedQty } from '../src/core/lot';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture } from './support/final-close-fixture';
import { InProcessPlace, ensureInProcessWarehouse, inProcessWorkOrder } from './support/in-process-fixture';
import { contractValidator } from './support/wip-lot-fixture';
import { expectOnceAfterFailure, sameKey } from './support/resend-after-failure';

const AT = (hour: number) => `2026-12-21T${String(hour).padStart(2, '0')}:00:00.000Z`;
const RESULTS = '/api/production/production-results';
const CANCELLED_MESSAGE = '취소한 실적은 고칠 수 없습니다. 실적을 새로 입력해 주세요.';

describe('실적 취소 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;
  let inProcess: InProcessPlace;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, `RCN${randomUUID().slice(0, 4).toUpperCase()}`, ['W-01-10', 'P-02-06', 'W-02-06']);
    await fx.setup();
    inProcess = await ensureInProcessWarehouse(prisma, fx.wip);
    await prisma.routing_operation.update({ where: { routing_operation_id: fx.ids.operationQ }, data: { material_input_managed: false } });
    await prisma.bom_component.updateMany({ where: { routing_operation_id: fx.ids.operationQ }, data: { component_item_id: fx.wip.ids.itemX } });
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  const validate = contractValidator('production-02생산실행.json', 'POST /production/production-results/{productionResultId}:cancel', 201);
  const cancel = (resultId: number) => fx.http().post(`${RESULTS}/${resultId}:cancel`).set('Cookie', fx.cookie)
    .set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.wip.workerNo).send({ reasonCode: 'DUPLICATE_ENTRY' });
  const correct = (resultId: number, goodQty: number) => fx.http().post(`${RESULTS}/${resultId}:correct`).set('Cookie', fx.cookie)
    .set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.wip.workerNo).send({ reasonCode: 'MISENTRY', goodQty });
  const live = async (lotId: bigint) => (await liveAllocatedQty(prisma, [lotId])).get(lotId)?.toNumber() ?? 0;
  const lotStock = async (lotId: bigint, inside = true) => (await prisma.inventory_balance.findMany({ where: { lot_id: lotId } }))
    .filter((row) => (row.warehouse_id === inProcess.warehouseId) === inside).reduce((sum, row) => sum + row.on_hand_qty.toNumber(), 0);
  const lockedMessage = (body: { errors: { code: string; message: string }[] }) => {
    expect(body.errors[0].code).toBe('STATE_LOCKED');
    return body.errors[0].message;
  };

  /** 지시 100 · LOT 하나에 양품 `good` 을 담은 실적. */
  async function recorded(good = 30) {
    const { workOrderId, slots } = await fx.released('x_10', 100, 1);
    const result = await fx.result(workOrderId, slots[0].lot_id, good, AT(1)).expect(201);
    return { workOrderId, lotId: slots[0].lot_id, resultId: Number(result.body.productionResultId) };
  }

  it('취소하면 누계와 LOT 수량이 0 이 되고 원본은 남는다 — 최신 목록에는 취소 행만 남는다', async () => {
    const { workOrderId, lotId, resultId } = await recorded();
    const { body } = await expectOnceAfterFailure(prisma, sameKey(() => cancel(resultId)), 201);
    expect(validate(body)).toBe(true);
    expect(body).toMatchObject({
      correctsProductionResultId: resultId, cancelled: true, goodQty: 0, defectQty: 0, holdQty: 0, scrapQty: 0, reworkQty: 0,
      workOrderProgress: { goodQty: 0 },
    });
    expect(await live(lotId)).toBe(0);
    const all = await fx.http().get(RESULTS).query({ workOrderId: Number(workOrderId) }).set('Cookie', fx.cookie).expect(200);
    expect(all.body.items.map((row: { productionResultId: number; cancelled: boolean }) => [row.productionResultId, row.cancelled]).sort())
      .toEqual([[resultId, false], [body.productionResultId, true]].sort());
    const latest = await fx.http().get(RESULTS).query({ workOrderId: Number(workOrderId), latestOnly: true }).set('Cookie', fx.cookie).expect(200);
    expect(latest.body.items.map((row: { productionResultId: number }) => row.productionResultId)).toEqual([body.productionResultId]);
  });

  it('재공 W/O — 취소하면 재공에 잡힌 생산 LOT 재고가 실적 전으로 돌아간다', async () => {
    const { workOrderId, lots } = await inProcessWorkOrder(prisma, fx.wip, inProcess, 20, 20);
    const result = await fx.wip.result(workOrderId, lots[0].lot_id, 12, AT(1)).expect(201);
    expect(await lotStock(lots[0].lot_id)).toBe(12);
    await cancel(result.body.productionResultId).expect(201);
    expect(await lotStock(lots[0].lot_id)).toBe(0);
  });

  it('자동 차감 W/O — 취소하면 재공에서 뺀 자재가 돌아오고 자동 투입은 취소된다', async () => {
    await prisma.inventory_balance.updateMany({ where: { item_id: fx.wip.ids.itemX, warehouse_id: inProcess.warehouseId }, data: { on_hand_qty: 0 } });
    const source = await inProcessWorkOrder(prisma, fx.wip, inProcess, 10, 10);
    await fx.wip.result(source.workOrderId, source.lots[0].lot_id, 10, AT(0)).expect(201);
    const { workOrderId, slots } = await fx.released('q_10', 10, 1);
    const result = await fx.result(workOrderId, slots[0].lot_id, 4, AT(1)).expect(201);
    expect(await lotStock(source.lots[0].lot_id)).toBe(6);

    await cancel(result.body.productionResultId).expect(201);

    expect(await lotStock(source.lots[0].lot_id)).toBe(10);
    const autos = await prisma.material_consumption.findMany({ where: { work_order_id: workOrderId, consumption_type_code: 'IN_PROCESS_AUTO' } });
    expect(autos.map((row) => row.status_code)).toEqual(['CANCELLED']);
  });

  it('입고한 LOT 의 실적은 400 이고 아무것도 바뀌지 않는다 — 입고 전 LOT 만 취소한다', async () => {
    const { workOrderId, lotId, resultId } = await recorded(100);
    await fx.wip.complete(lotId, AT(2)).expect(200);
    const location = await prisma.location.findUniqueOrThrow({ where: { location_id: fx.wip.ids.location } });
    await fx.http().post('/api/logistics/goods-receipts').set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).send({
      receiptTypeCode: 'PRODUCT', plantId: Number(fx.wip.ids.plant), warehouseId: Number(location.warehouse_id),
      receiptDatetime: AT(3), businessDate: '2026-12-21',
      lines: [{
        itemId: Number(fx.wip.ids.itemX), lotId: Number(lotId), receiptQty: 10, uomId: Number(fx.uom),
        qualityStatusCode: 'NORMAL', inventoryStatusCode: 'AVAILABLE', destinationLocationId: Number(fx.wip.ids.location),
      }],
    }).expect(201);

    const { body } = await cancel(resultId).expect(400);

    expect(lockedMessage(body)).toBe('이 LOT은 이미 입고되어 수량을 정정할 수 없습니다. 입고를 취소한 뒤 정정해 주세요.');
    expect(await prisma.production_result.count({ where: { work_order_id: workOrderId } })).toBe(1);
    expect(await live(lotId)).toBe(100);
  });

  it('마감한 W/O 의 실적은 정정과 같은 400 이다', async () => {
    const { workOrderId, resultId } = await recorded();
    await prisma.work_order.update({ where: { work_order_id: workOrderId }, data: { status_code: 'CLOSED' } });
    const { body } = await cancel(resultId).expect(400);
    expect(lockedMessage(body)).toBe('이 작업지시는 마감되어 수량을 정정할 수 없습니다. ERP 생산입고가 이미 송신 대기 중입니다.');
  });

  it('취소한 실적은 정정·다시 취소·저장 전 확인을 받지 않고, 취소된 원본은 「이미 정정됨」이다', async () => {
    const { workOrderId, resultId } = await recorded();
    const cancelled = (await cancel(resultId).expect(201)).body.productionResultId as number;

    expect(lockedMessage((await correct(cancelled, 10).expect(400)).body)).toBe(CANCELLED_MESSAGE);
    expect(lockedMessage((await cancel(cancelled).expect(400)).body)).toBe(CANCELLED_MESSAGE);
    const checked = await fx.http().get(`/api/production/work-orders/${workOrderId}/result-check`)
      .query({ goodQty: 10, productionResultId: cancelled }).set('Cookie', fx.cookie).expect(400);
    expect(checked.body.errors[0]).toMatchObject({ field: 'productionResultId', code: 'STATE_LOCKED', message: CANCELLED_MESSAGE });
    expect(lockedMessage((await cancel(resultId).expect(400)).body)).toBe('이미 정정된 실적입니다. 최신 정정본을 정정하십시오.');
    expect(await prisma.production_result.count({ where: { work_order_id: workOrderId } })).toBe(2);
  });

  it('정정본은 취소할 수 있다 — 누계가 0 이 된다', async () => {
    const { resultId } = await recorded();
    const corrected = (await correct(resultId, 20).expect(201)).body.productionResultId as number;
    const { body } = await cancel(corrected).expect(201);
    expect(body).toMatchObject({ correctsProductionResultId: corrected, cancelled: true, workOrderProgress: { goodQty: 0 } });
  });

  it('실적을 모두 취소한 W/O 는 실적 없는 W/O 다 — 관리웹 W/O 취소를 받는다', async () => {
    const { workOrderId, lots } = await fx.wip.releasedWorkOrder('x_10', 10);
    const result = await fx.wip.result(workOrderId, lots[0].lot_id, 5, AT(1)).expect(201);
    const cancelWorkOrder = async (status: number) => fx.http().post(`/api/production/work-orders/${workOrderId}:cancel`).set('Cookie', fx.cookie)
      .set('Idempotency-Key', randomUUID()).set('If-Match', String(await fx.version(workOrderId))).send({ reasonCode: 'PLAN_CHANGE' }).expect(status);

    expect(lockedMessage((await cancelWorkOrder(400)).body)).toBe('실적이 있어 작업지시를 취소할 수 없습니다. 마감으로 끝내세요.');
    await cancel(result.body.productionResultId).expect(201);
    await cancelWorkOrder(200);
    expect((await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } })).status_code).toBe('CANCELLED');
  });

  it('완료한 LOT 의 실적을 취소하면 LOT 완료가 풀린다', async () => {
    const { lotId, resultId } = await recorded(100);
    await fx.wip.complete(lotId, AT(2)).expect(200);
    await cancel(resultId).expect(201);
    expect((await prisma.lot.findUniqueOrThrow({ where: { lot_id: lotId } })).completed_at).toBeNull();
  });

  // POP 은 취소 행에 남은 LOT(배분 0)을 보고 「라벨만 있고 실적 없는 LOT」과 구별해 다시 입력받는다(client#2530).
  it('취소한 LOT 에 실적을 다시 넣고 완료할 수 있다 — 취소 행은 그 LOT 을 배분 0 으로 남긴다', async () => {
    const { workOrderId, lotId, resultId } = await recorded(100);
    await fx.wip.complete(lotId, AT(2)).expect(200);
    const { body } = await cancel(resultId).expect(201);
    expect(body.lotAllocations).toMatchObject([{ lotId: Number(lotId), allocatedQty: 0 }]);

    await fx.result(workOrderId, lotId, 100, AT(3)).expect(201);

    expect(await live(lotId)).toBe(100);
    await fx.wip.complete(lotId, AT(4)).expect(200);
    const latest = await fx.http().get(RESULTS).query({ workOrderId: Number(workOrderId), latestOnly: true }).set('Cookie', fx.cookie).expect(200);
    expect(latest.body.items.map((row: { cancelled: boolean; lotAllocations: { lotId: number; allocatedQty: number }[] }) =>
      [row.cancelled, row.lotAllocations.map((allocation) => [allocation.lotId, allocation.allocatedQty])]).sort())
      .toEqual([[false, [[Number(lotId), 100]]], [true, [[Number(lotId), 0]]]]);
  });

  it('POP — 「실적 입력」이 켜진 단말은 취소하고 단말 감사에 CANCELLED 로 남는다 · 「자재 투입」만 켜진 단말은 401', async () => {
    const { resultId } = await recorded();
    const input = await fx.pop(`I-${fx.wip.next()}`, { can_input_material: true });
    await fx.asPop(fx.http().post(`${RESULTS}/${resultId}:cancel`).set('Idempotency-Key', randomUUID()), input)
      .send({ reasonCode: 'DUPLICATE_ENTRY' }).expect(401);

    const pop = await fx.pop(`R-${fx.wip.next()}`, { can_input_result: true });
    const { body } = await fx.asPop(fx.http().post(`${RESULTS}/${resultId}:cancel`).set('Idempotency-Key', randomUUID()), pop)
      .send({ reasonCode: 'OTHER', note: '다른 W/O 에 입력' }).expect(201);

    expect(body).toMatchObject({ cancelled: true, remarks: '다른 W/O 에 입력' });
    const audit = await prisma.audit_event.findMany({ where: { target_type_code: 'PRODUCTION_RESULT', target_id: BigInt(body.productionResultId) } });
    expect(audit.map((row) => row.event_type_code)).toEqual(['CANCELLED']);
  });
});
