/**
 * 앞 W/O 가 채우다 만 LOT 이어 채우기(사용자 결정 2026-12-29) — 주간 W/O 는 400 개로 마감하고, 야간 W/O 가 자기 실적 272 개로 같은 LOT 을
 * 672 개까지 채운다. 실적은 W/O 마다 남고 LOT·재공 재고는 합쳐진다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { acceptLotOqc } from './support/accepted-lot-oqc';
import { InProcessPlace, ensureInProcessWarehouse, inProcessWorkOrder } from './support/in-process-fixture';
import { WipLotFixture, contractValidator } from './support/wip-lot-fixture';

const DAY_AT = '2026-11-25T03:00:00.000Z';
const NIGHT_AT = '2026-11-25T14:00:00.000Z';
const NOT_USABLE = '이 W/O 에 담을 수 없는 LOT 입니다. 현재 LOT 을 다시 불러온 뒤 저장해 주세요.';

describe('앞 W/O 가 채우다 만 LOT 이어 채우기 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: WipLotFixture;
  let place: InProcessPlace;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    // 동시 요청을 보낸다 — 한 요청이 끝날 때 supertest 가 서버를 닫지 않게 먼저 열어 둔다.
    await app.listen(0);
    prisma = app.get(PrismaService);
    fx = new WipLotFixture(app, prisma, 'CONTLOT', ['W-01-10', 'P-02-06']);
    await fx.setup();
    place = await ensureInProcessWarehouse(prisma, fx);
  }, 120_000);

  // 시험마다 같은 라인·품목이라, 앞 시험이 남긴 덜 찬 LOT 을 치운다.
  beforeEach(() => prisma.lot.updateMany({ where: { plant_id: fx.ids.plant, completed_at: null }, data: { completed_at: new Date() } }));

  afterAll(async () => {
    await app.close();
  });

  const workOrder = (orderQty = 672) => inProcessWorkOrder(prisma, fx, place, orderQty, 672);
  const current = async (workOrderId: bigint) => (await fx.listLots({ workOrderId: Number(workOrderId), currentOnly: true }).expect(200)).body.items[0];
  const filled = async (lotId: bigint) => (await fx.http().get(`/api/trace/lots/${lotId}?withProgress=true`).set('Cookie', fx.cookie).expect(200)).body.lot;

  async function close(workOrderId: bigint, reasonCode = 'MATERIAL_SHORTAGE'): Promise<void> {
    const { version_no: version } = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } });
    await fx.http().post(`/api/production/work-orders/${workOrderId}:close`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
      .set('If-Match', String(version)).send({ remainderDispositionCode: 'CARRY_OVER', reasonCode }).expect(200);
  }

  /** 주간 W/O 가 672 중 400 을 채우고 마감한 LOT 과, 그다음 야간 W/O. */
  async function handedOver() {
    const day = await workOrder();
    await fx.result(day.workOrderId, day.lots[0].lot_id, 400, DAY_AT).expect(201);
    await close(day.workOrderId);
    const night = await workOrder(1344);
    return { day, night, lot: day.lots[0] };
  }

  const correct = (productionResultId: number, body: Record<string, unknown>) =>
    fx.http().post(`/api/production/production-results/${productionResultId}:correct`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
      .set('X-Worker-No', fx.workerNo).send({ reasonCode: 'OTHER', note: '시험', ...body });

  const completeShort = (lotId: bigint) =>
    fx.http().post(`/api/trace/lots/${lotId}:complete`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.workerNo)
      .send({ businessDate: '2026-11-25', occurredAt: NIGHT_AT, completionVarianceReasonCode: 'EQUIPMENT_FAILURE' });

  async function receive(lotId: bigint, qty: number) {
    const { warehouse_id: warehouseId } = await prisma.location.findUniqueOrThrow({ where: { location_id: fx.ids.location } });
    return fx.http().post('/api/logistics/goods-receipts').set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).send({
      receiptTypeCode: 'PRODUCT', plantId: Number(fx.ids.plant), warehouseId: Number(warehouseId), receiptDatetime: NIGHT_AT, businessDate: '2026-11-25',
      lines: [{
        itemId: Number(fx.ids.itemX), lotId: Number(lotId), receiptQty: qty, uomId: Number(fx.ids.uom),
        qualityStatusCode: 'NORMAL', inventoryStatusCode: 'AVAILABLE', destinationLocationId: Number(fx.ids.location),
      }],
    });
  }

  const refused = async (workOrderId: bigint, lotId: bigint) => {
    const { body } = await fx.result(workOrderId, lotId, 10, NIGHT_AT).expect(400);
    expect(body.errors).toEqual([expect.objectContaining({ field: 'lotAllocations', code: 'INVALID', message: NOT_USABLE })]);
  };

  it('야간 W/O 의 현재 LOT 으로 먼저 나오고, 272 를 담으면 LOT·재공은 672 · 실적은 400 과 272 로 남는다', async () => {
    const { day, night, lot } = await handedOver();

    const response = await fx.listLots({ workOrderId: Number(night.workOrderId), currentOnly: true }).expect(200);
    const validate = contractValidator('logistics-01자재창고.json', 'GET /trace/lots');
    expect([validate(response.body), validate.errors]).toEqual([true, null]);
    const dayNo = (await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: day.workOrderId } })).work_order_no;
    expect(response.body.items).toEqual([expect.objectContaining({
      lotId: Number(lot.lot_id), sourceWorkOrder: { workOrderId: Number(day.workOrderId), workOrderNo: dayNo, closed: true },
    })]);

    await fx.result(night.workOrderId, lot.lot_id, 272, NIGHT_AT).expect(201);

    expect(await filled(lot.lot_id)).toMatchObject({ statusCode: 'NORMAL', sourceWorkOrder: { closed: true }, progress: { goodQty: 672 } });
    const balances = await prisma.inventory_balance.findMany({ where: { lot_id: lot.lot_id } });
    expect(balances.map((row) => [row.location_id, row.on_hand_qty.toNumber()])).toEqual([[place.locationId, 672]]);
    const results = await prisma.production_result.findMany({ where: { work_order_id: { in: [day.workOrderId, night.workOrderId] } }, orderBy: { occurred_at: 'asc' } });
    expect(results.map((row) => [row.work_order_id, row.good_qty.toNumber()])).toEqual([[day.workOrderId, 400], [night.workOrderId, 272]]);

    // 다 찼으니 다음 현재 LOT 은 야간 W/O 자기 것이고, 라벨 스캔으로 완료된다.
    expect(await current(night.workOrderId)).toMatchObject({ lotId: Number(night.lots[0].lot_id), sourceWorkOrder: { closed: false } });
    await fx.complete(lot.lot_id, NIGHT_AT).expect(200);
  });

  it('야간이 자기 LOT 을 먼저 채우기 시작했어도 앞 LOT 이 먼저이고, 야간도 다 못 채우고 마감하면 그다음 W/O 가 이어받는다', async () => {
    // 주간이 두 번째 LOT 을 채우다 말았다 — 회차 번호로 고르면 야간의 첫 LOT 이 앞선다.
    const day = await workOrder(1344);
    const lot = day.lots[1];
    await fx.result(day.workOrderId, lot.lot_id, 400, DAY_AT).expect(201);
    await close(day.workOrderId);
    const night = await workOrder();
    await fx.result(night.workOrderId, lot.lot_id, 100, NIGHT_AT).expect(201);
    await fx.result(night.workOrderId, night.lots[0].lot_id, 5, '2026-11-25T15:00:00.000Z').expect(201);
    expect(await current(night.workOrderId)).toMatchObject({ lotId: Number(lot.lot_id) });
    await close(night.workOrderId);
    const next = await workOrder();

    expect(await current(next.workOrderId)).toMatchObject({ lotId: Number(lot.lot_id) });
    await fx.result(next.workOrderId, lot.lot_id, 172, NIGHT_AT).expect(201);
  });

  it('앞 W/O 가 마감 전이면 이어 채우지 못한다', async () => {
    const day = await workOrder();
    await fx.result(day.workOrderId, day.lots[0].lot_id, 400, DAY_AT).expect(201);
    const night = await workOrder();

    expect(await current(night.workOrderId)).toMatchObject({ lotId: Number(night.lots[0].lot_id) });
    await refused(night.workOrderId, day.lots[0].lot_id);
  });

  it.each<[string, (ctx: { day: bigint; lotId: bigint }) => Promise<unknown>]>([
    ['다른 라인', async ({ day }) => {
      const line = await prisma.production_line.create({ data: { plant_id: fx.ids.plant, line_code: `${fx.prefix}-${fx.run}-L${fx.next()}`, line_name: '다른 라인' } });
      return moveClosed(day, 'production_line_id', line.production_line_id);
    }],
    ['다른 품목', ({ day }) => moveClosed(day, 'item_id', fx.ids.itemOth)],
    ['다른 공정', ({ day }) => moveClosed(day, 'routing_operation_id', fx.operations.oth_20)],
    ['다른 재공 위치', ({ day }) => moveClosed(day, 'in_process_location_id', fx.ids.location)],
    ['재작업 W/O', ({ day }) => moveClosed(day, 'work_order_type_code', 'REWORK')],
    ['보류', ({ lotId }) => prisma.lot_hold.create({ data: { lot_id: lotId, reason_code: 'SUSPECT', status_code: 'HELD', held_at: new Date(), held_by: fx.ids.userId } })],
    ['불량', ({ lotId }) => prisma.lot.update({ where: { lot_id: lotId }, data: { status_code: 'DEFECTIVE' } })],
    ['OQC 합격', ({ lotId }) => acceptLotOqc(prisma, lotId)],
    ['완료', ({ lotId }) => prisma.lot.update({ where: { lot_id: lotId }, data: { completed_at: new Date() } })],
  ])('%s 이면 현재 LOT 으로 나오지 않고 실적도 받지 않는다', async (_name, change) => {
    const { day, night, lot } = await handedOver();
    await change({ day: day.workOrderId, lotId: lot.lot_id });

    expect(await current(night.workOrderId)).toMatchObject({ lotId: Number(night.lots[0].lot_id) });
    await refused(night.workOrderId, lot.lot_id);
  });

  it('제품 입고한 LOT 은 덜 찼어도 이어 채우지 못한다', async () => {
    const { night, lot } = await handedOver();
    await completeShort(lot.lot_id).expect(200);
    expect((await receive(lot.lot_id, 100)).status).toBe(201);
    // 규칙이 바뀌기 전에 완료 없이 입고한 LOT 이 있다.
    await prisma.lot.update({ where: { lot_id: lot.lot_id }, data: { completed_at: null } });

    expect(await current(night.workOrderId)).toMatchObject({ lotId: Number(night.lots[0].lot_id) });
    await refused(night.workOrderId, lot.lot_id);
  });

  it('마감된 W/O 의 LOT 도 완료 전에는 입고하지 못하고, 이어 채울 사람이 없으면 미달 사유로 완료해 입고한다', async () => {
    const { day, night, lot } = await handedOver();
    const early = await receive(lot.lot_id, 400);
    expect([early.status, early.body.errors]).toEqual([400, [expect.objectContaining({ field: 'lines[0].lotId', code: 'STATE_LOCKED' })]]);
    await fx.complete(lot.lot_id, NIGHT_AT).expect(400);

    const completed = await completeShort(lot.lot_id).expect(200);

    expect(completed.body).toMatchObject({ completedAt: NIGHT_AT, completionVarianceReasonCode: 'EQUIPMENT_FAILURE' });
    const closed = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: day.workOrderId } });
    expect(closed.completion_variance_reason_code).toBe('MATERIAL_SHORTAGE');
    expect(await current(night.workOrderId)).toMatchObject({ lotId: Number(night.lots[0].lot_id) });
    expect((await receive(lot.lot_id, 400)).status).toBe(201);
  });

  it('야간이 이어 채우는 것과 미달로 완료하는 것이 겹치면 하나만 된다', async () => {
    const { night, lot } = await handedOver();

    const [recorded, completed] = await Promise.all([fx.result(night.workOrderId, lot.lot_id, 272, NIGHT_AT), completeShort(lot.lot_id)]);

    expect([[201, 400], [400, 200]]).toContainEqual([recorded.status, completed.status]);
    expect((await filled(lot.lot_id)).progress.goodQty).toBe(recorded.status === 201 ? 672 : 400);
  });

  it('두 W/O 가 남은 자리를 동시에 채우면 하나만 받는다', async () => {
    const { night, lot } = await handedOver();
    const other = await workOrder();

    const statuses = await Promise.all([night, other].map(async ({ workOrderId }) => (await fx.result(workOrderId, lot.lot_id, 272, NIGHT_AT)).status));

    expect(statuses.sort()).toEqual([201, 400]);
    expect((await filled(lot.lot_id)).progress.goodQty).toBe(672);
  });

  it('야간 실적을 정정하면 이어받은 LOT 의 수량만 바뀌고, 양품 0 이던 실적은 그 LOT 을 골라 담는다', async () => {
    const { night, lot } = await handedOver();
    const recorded = await fx.result(night.workOrderId, lot.lot_id, 272, NIGHT_AT).expect(201);

    await correct(recorded.body.productionResultId, { goodQty: 250 }).expect(201);
    expect((await filled(lot.lot_id)).progress.goodQty).toBe(650);

    const defect = await fx.http().post('/api/production/production-results').set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.workerNo)
      .send({ workOrderId: Number(night.workOrderId), uomId: Number(fx.ids.uom), resultSourceCode: 'MANUAL', occurredAt: NIGHT_AT, goodQty: 0, defectQty: 22 }).expect(201);
    await correct(defect.body.productionResultId, { goodQty: 22, defectQty: 0, lotId: Number(lot.lot_id) }).expect(201);
    expect((await filled(lot.lot_id)).progress.goodQty).toBe(672);
  });

  it('앞 W/O 의 PQC 가 끝나지 않았으면 야간이 채워도 LOT 을 정상으로 올리지 않는다', async () => {
    const day = await workOrder();
    await prisma.inspection_request.create({ data: {
      inspection_request_no: `${fx.prefix}-${fx.run}-PQC${fx.next()}`, inspection_type_code: 'PQC', target_type_code: 'WORK_ORDER',
      target_id: day.workOrderId, work_order_id: day.workOrderId, item_id: fx.ids.itemX, target_qty: 672, uom_id: fx.ids.uom,
      status_code: 'REQUESTED', requested_at: new Date(DAY_AT),
    } });
    await fx.result(day.workOrderId, day.lots[0].lot_id, 400, DAY_AT).expect(201);
    await close(day.workOrderId);
    const night = await workOrder();

    await fx.result(night.workOrderId, day.lots[0].lot_id, 272, NIGHT_AT).expect(201);

    expect((await filled(day.lots[0].lot_id)).statusCode).toBe('INSPECTION_PENDING');
  });

  it('LOT 을 채우다 만 W/O 의 마감 사유는 교대 종료로 추천한다 — 이어받은 LOT 도 같고, LOT 이 딱 떨어지거나 완료하면 추천하지 않는다', async () => {
    const suggested = async (workOrderId: bigint) => (await fx.http().get(`/api/production/work-orders/${workOrderId}`).set('Cookie', fx.cookie).expect(200))
      .body.progress.suggestedVarianceReasonCode;
    const day = await workOrder(1344);
    await fx.result(day.workOrderId, day.lots[0].lot_id, 672, DAY_AT).expect(201);
    expect(await suggested(day.workOrderId)).not.toBe('SHIFT_END');
    await fx.complete(day.lots[0].lot_id, DAY_AT).expect(200);
    await fx.result(day.workOrderId, day.lots[1].lot_id, 400, DAY_AT).expect(201);
    expect(await suggested(day.workOrderId)).toBe('SHIFT_END');
    await close(day.workOrderId, 'SHIFT_END');
    expect((await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: day.workOrderId } })).completion_variance_reason_code).toBe('SHIFT_END');

    const night = await workOrder(1344);
    await fx.result(night.workOrderId, day.lots[1].lot_id, 100, NIGHT_AT).expect(201);
    expect(await suggested(night.workOrderId)).toBe('SHIFT_END');
    await completeShort(day.lots[1].lot_id).expect(200);
    expect(await suggested(night.workOrderId)).not.toBe('SHIFT_END');
  });

  /** 마감된 W/O 는 트리거가 고치지 못하게 막는다 — 조건 하나만 다른 앞 W/O 를 만들려고 잠시 끈다. */
  async function moveClosed(workOrderId: bigint, column: string, value: bigint | string): Promise<void> {
    await prisma.$transaction([
      prisma.$executeRawUnsafe('SET LOCAL session_replication_role = replica'),
      prisma.$executeRawUnsafe(`UPDATE production.work_order SET ${column} = $1 WHERE work_order_id = $2`, value, workOrderId),
    ]);
  }
});
