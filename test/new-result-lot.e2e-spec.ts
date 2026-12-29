/**
 * 실적을 저장할 때 생산 LOT 만들기(사용자 결정 2026-12-29) — 채우던 LOT 이 없으면 실적과 함께 LOT 을 하나 만들어 담는다. LOT 이 하나도 없는
 * W/O(앞으로 배포가 LOT 을 만들지 않을 때)와, 미리 만든 LOT 을 다 쓴 W/O 가 모두 이 길을 쓴다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { InProcessPlace, ensureInProcessWarehouse, inProcessWorkOrder } from './support/in-process-fixture';
import { WipLotFixture, contractValidator } from './support/wip-lot-fixture';

/** 하노이는 26일 새벽 1시 — LOT 번호의 날짜는 공장 현지 날짜를 따른다. */
const AT = '2026-11-25T18:00:00.000Z';

describe('실적을 저장할 때 새 LOT 만들기 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: WipLotFixture;
  let place: InProcessPlace;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    // 동시 요청 — 듣지 않는 서버에 supertest 를 병렬로 붙이면 먼저 끝난 요청이 서버를 닫는다.
    await app.listen(0);
    prisma = app.get(PrismaService);
    fx = new WipLotFixture(app, prisma, 'NEWLOT', ['P-02-06']);
    await fx.setup();
    place = await ensureInProcessWarehouse(prisma, fx);
  }, 120_000);

  // 시험마다 같은 라인·품목이라, 앞 시험이 남긴 덜 찬 LOT 을 치운다.
  beforeEach(() => prisma.lot.updateMany({ where: { plant_id: fx.ids.plant, completed_at: null }, data: { completed_at: new Date() } }));

  afterAll(async () => {
    await app.close();
  });

  const slots = (workOrderId: bigint) => prisma.lot.findMany({
    where: { source_type_code: 'WORK_ORDER', source_id: workOrderId }, orderBy: { work_order_lot_seq: 'asc' },
  });
  const results = (workOrderId: bigint) => prisma.production_result.count({ where: { work_order_id: workOrderId } });

  /** 672 짜리로 배포했지만 LOT 은 아직 하나도 없는 W/O. */
  async function withoutLots(orderQty = 2700) {
    const { workOrderId, lots } = await inProcessWorkOrder(prisma, fx, place, orderQty, 672);
    const [first] = await slots(workOrderId);
    await prisma.lot.deleteMany({ where: { lot_id: { in: lots.map((lot) => lot.lot_id) } } });
    return { workOrderId, released: first };
  }

  const save = (workOrderId: bigint, body: Record<string, unknown>, key: string = randomUUID()) =>
    fx.http().post('/api/production/production-results').set('Cookie', fx.cookie).set('Idempotency-Key', key).set('X-Worker-No', fx.workerNo)
      .send({ workOrderId: Number(workOrderId), uomId: Number(fx.ids.uom), resultSourceCode: 'MANUAL', occurredAt: AT, ...body });
  const correct = (productionResultId: number, body: Record<string, unknown>) =>
    fx.http().post(`/api/production/production-results/${productionResultId}:correct`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
      .set('X-Worker-No', fx.workerNo).send({ reasonCode: 'REJUDGE', ...body });

  async function refused(workOrderId: bigint, body: Record<string, unknown>, code: string, message: string) {
    const before = [await results(workOrderId), (await slots(workOrderId)).length];
    const { body: answer } = await save(workOrderId, body).expect(400);
    expect(answer.errors).toEqual([expect.objectContaining({ field: 'newLot', code, message: expect.stringContaining(message) })]);
    expect([await results(workOrderId), (await slots(workOrderId)).length]).toEqual(before);
  }

  it('LOT 이 없는 W/O 에 저장하면 배포가 만들던 것과 같은 LOT 하나에 담기고, 완료한 뒤에는 다음 순번이 생긴다', async () => {
    const { workOrderId, released } = await withoutLots();

    const key = randomUUID();
    const { body } = await save(workOrderId, { goodQty: 400, newLot: true }, key).expect(201);

    const validate = contractValidator('production-02생산실행.json', 'POST /production/production-results', 201);
    expect([validate(body), validate.errors]).toEqual([true, null]);
    const [lot] = await slots(workOrderId);
    expect(body.lotAllocations).toEqual([{ lotId: Number(lot.lot_id), lotNo: lot.lot_no, allocatedQty: 400 }]);
    expect(lot).toMatchObject({
      work_order_lot_seq: 1, lifecycle_status_code: 'ACTIVE', status_code: 'NORMAL', completed_at: null,
      item_id: released.item_id, uom_id: released.uom_id, plant_id: released.plant_id, lot_type_code: released.lot_type_code,
      bom_id: released.bom_id, bom_version: released.bom_version, source_type_code: released.source_type_code,
    });
    expect(lot.initial_qty.toNumber()).toBe(672);
    expect(lot.lot_no).toContain('20261126');
    const stock = await prisma.inventory_balance.findMany({ where: { lot_id: lot.lot_id } });
    expect(stock.map((row) => [row.location_id, row.on_hand_qty.toNumber()])).toEqual([[place.locationId, 400]]);

    // 응답을 못 받은 POP 이 같은 키로 다시 보내도 LOT 은 하나다.
    expect((await save(workOrderId, { goodQty: 400, newLot: true }, key).expect(201)).body.lotAllocations).toEqual(body.lotAllocations);
    expect(await slots(workOrderId)).toHaveLength(1);

    await refused(workOrderId, { goodQty: 672, newLot: true }, 'STATE_LOCKED', '채우던 LOT 이 있습니다.');
    await fx.result(workOrderId, lot.lot_id, 272, AT).expect(201);
    await fx.complete(lot.lot_id, AT).expect(200);
    await prisma.work_order.update({ where: { work_order_id: workOrderId }, data: { lot_size: 600 } });
    await save(workOrderId, { goodQty: 600, newLot: true }).expect(201);
    expect((await slots(workOrderId)).map((row) => [row.work_order_lot_seq, row.initial_qty.toNumber()])).toEqual([[1, 672], [2, 600]]);
  });

  it('배포 때 만든 LOT 은 다 쓴 뒤에만 더 만든다', async () => {
    const { workOrderId, lots } = await inProcessWorkOrder(prisma, fx, place, 1000, 500);
    await refused(workOrderId, { goodQty: 500, newLot: true }, 'STATE_LOCKED', '채우던 LOT 이 있습니다.');
    for (const lot of lots) {
      await fx.result(workOrderId, lot.lot_id, 500, AT).expect(201);
      await fx.complete(lot.lot_id, AT).expect(200);
    }

    await save(workOrderId, { goodQty: 100, newLot: true }).expect(201);
    expect((await slots(workOrderId)).map((row) => [row.work_order_lot_seq, row.initial_qty.toNumber()])).toEqual([[1, 500], [2, 500], [3, 500]]);
  });

  it('앞 W/O 가 채우다 만 LOT 이 있으면 만들지 않고, 그 LOT 을 완료하면 만든다', async () => {
    const day = await withoutLots();
    const { body } = await save(day.workOrderId, { goodQty: 400, newLot: true }).expect(201);
    const { version_no: version } = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: day.workOrderId } });
    await fx.http().post(`/api/production/work-orders/${day.workOrderId}:close`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
      .set('If-Match', String(version)).send({ remainderDispositionCode: 'CARRY_OVER', reasonCode: 'MATERIAL_SHORTAGE' }).expect(200);
    const night = await withoutLots();

    await refused(night.workOrderId, { goodQty: 672, newLot: true }, 'STATE_LOCKED', '채우던 LOT 이 있습니다.');
    await fx.result(night.workOrderId, BigInt(body.lotAllocations[0].lotId), 272, AT).expect(201);
    await fx.complete(BigInt(body.lotAllocations[0].lotId), AT).expect(200);
    await save(night.workOrderId, { goodQty: 672, newLot: true }).expect(201);
    expect(await slots(night.workOrderId)).toHaveLength(1);
  });

  it('두 단말이 같은 W/O 에 함께 저장하면 하나만 되고, 다른 W/O 끼리는 둘 다 된다', async () => {
    const same = await withoutLots();
    const both = await Promise.all([1, 2].map(() => save(same.workOrderId, { goodQty: 672, newLot: true })));
    expect(both.map((response) => response.status).sort()).toEqual([201, 400]);
    expect(both.find((response) => response.status === 400)?.body.errors).toEqual([expect.objectContaining({ field: 'newLot', code: 'STATE_LOCKED' })]);
    expect([await results(same.workOrderId), (await slots(same.workOrderId)).length]).toEqual([1, 1]);

    const orders = [await withoutLots(), await withoutLots(), await withoutLots()];
    const saved = await Promise.all(orders.map((order) => save(order.workOrderId, { goodQty: 672, newLot: true })));
    expect(saved.map((response) => response.status)).toEqual([201, 201, 201]);
    expect(new Set(saved.map((response) => response.body.lotAllocations[0].lotNo)).size).toBe(3);
  });

  it('PQC 가 끝나지 않았으면 새 LOT 도 검사 대기로 둔다', async () => {
    const { workOrderId } = await withoutLots();
    await prisma.inspection_request.create({ data: {
      inspection_request_no: `${fx.prefix}-${fx.run}-PQC${fx.next()}`, inspection_type_code: 'PQC', target_type_code: 'WORK_ORDER',
      target_id: workOrderId, work_order_id: workOrderId, item_id: fx.ids.itemX, target_qty: 672, uom_id: fx.ids.uom,
      status_code: 'REQUESTED', requested_at: new Date(AT),
    } });

    await save(workOrderId, { goodQty: 672, newLot: true }).expect(201);
    expect((await slots(workOrderId))[0]).toMatchObject({ lifecycle_status_code: 'ACTIVE', status_code: 'INSPECTION_PENDING' });
  });

  it('불량만 등록한 첫 실적을 양품으로 재판정하면서 LOT 을 만든다 — 양품이 있던 실적에는 만들지 않는다', async () => {
    const { workOrderId } = await withoutLots();
    const { body: defect } = await save(workOrderId, { defectQty: 5 }).expect(201);
    expect(await slots(workOrderId)).toEqual([]);

    const { body } = await correct(defect.productionResultId, { goodQty: 5, defectQty: 0, newLot: true }).expect(201);
    const [lot] = await slots(workOrderId);
    expect(lot).toMatchObject({ work_order_lot_seq: 1, lifecycle_status_code: 'ACTIVE', status_code: 'NORMAL' });
    expect(body.lotAllocations).toEqual([{ lotId: Number(lot.lot_id), lotNo: lot.lot_no, allocatedQty: 5 }]);

    const again = await correct(body.productionResultId, { goodQty: 6, newLot: true }).expect(400);
    expect(again.body.errors).toEqual([expect.objectContaining({ field: 'newLot', code: 'INVALID' })]);
    const mixed = await correct(body.productionResultId, { goodQty: 6, newLot: true, lotId: Number(lot.lot_id) }).expect(400);
    expect(mixed.body.errors).toEqual([expect.objectContaining({ field: 'newLot', code: 'INVALID' })]);
    expect(await slots(workOrderId)).toHaveLength(1);
  });

  it('담을 양품이 없거나 다른 LOT 을 함께 고르거나 W/O 에 LOT 크기가 없으면 거절한다', async () => {
    const { workOrderId } = await withoutLots();
    await refused(workOrderId, { defectQty: 5, newLot: true }, 'INVALID', '양품이 있어야');
    await refused(workOrderId, { goodQty: 5, newLot: true, lotAllocations: [] }, 'INVALID', '함께 고를 수 없습니다');
    await prisma.work_order.update({ where: { work_order_id: workOrderId }, data: { lot_size: null } });
    await refused(workOrderId, { goodQty: 5, newLot: true }, 'STATE_LOCKED', 'LOT 크기가 없습니다.');
  });

  it('추적 시스템 연동 W/O 에는 만들지 않는다', async () => {
    const { workOrderId } = await withoutLots();
    const { production_plan_id: _id, ...plan } = await prisma.production_plan.findUniqueOrThrow({ where: { production_plan_id: fx.ids.planX } });
    const automatic = await prisma.production_plan.create({ data: { ...plan, plan_no: `${fx.prefix}-${fx.run}-AUTO`, created_automatically: true } });
    await prisma.work_order.update({ where: { work_order_id: workOrderId }, data: { production_plan_id: automatic.production_plan_id } });
    await refused(workOrderId, { goodQty: 5, newLot: true }, 'STATE_LOCKED', '새로 만들 수 없습니다');
  });
});
