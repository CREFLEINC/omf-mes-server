/**
 * LOT 에는 LOT 크기까지만 담는다(사용자 결정 2026-12-29) — 672개짜리 LOT 에 673개는 담지 못하고, 넘는 수량은 새 LOT 에 담는다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { WipLotFixture } from './support/wip-lot-fixture';

const AT = '2026-11-25T03:00:00.000Z';
const over = (room: number) => `이 수량을 담으면 LOT 크기를 넘습니다. 더 담을 수 있는 수량은 ${room}입니다.`;
const FULL = '이 LOT 은 다 찼습니다. 더 만든 수량은 새 LOT 에 담아 주세요.';

describe('LOT 크기를 넘는 실적 거절 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: WipLotFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    // 동시 요청 — 한 요청이 끝날 때 supertest 가 서버를 닫지 않게 먼저 열어 둔다.
    await app.listen(0);
    prisma = app.get(PrismaService);
    fx = new WipLotFixture(app, prisma, 'LOTLIMIT', ['P-02-06']);
    await fx.setup();
  }, 120_000);

  // 시험마다 같은 라인·품목이라, 앞 시험이 남긴 덜 찬 LOT 을 치운다.
  beforeEach(() => prisma.lot.updateMany({ where: { plant_id: fx.ids.plant, completed_at: null }, data: { completed_at: new Date() } }));

  afterAll(async () => {
    await app.close();
  });

  const post = (path: string) => fx.http().post(`/api/production/${path}`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.workerNo);
  const save = (workOrderId: bigint, body: Record<string, unknown>) => post('production-results')
    .send({ workOrderId: Number(workOrderId), uomId: Number(fx.ids.uom), resultSourceCode: 'MANUAL', occurredAt: AT, ...body });
  const into = (workOrderId: bigint, ...parts: [bigint, number][]) => save(workOrderId, {
    goodQty: parts.reduce((sum, [, qty]) => sum + qty, 0), lotAllocations: parts.map(([lotId, allocatedQty]) => ({ lotId: Number(lotId), allocatedQty })),
  });
  const correct = (productionResultId: number, body: Record<string, unknown>) =>
    post(`production-results/${productionResultId}:correct`).send({ reasonCode: 'REJUDGE', ...body });
  const resize = (workOrderId: bigint, lotSize: number, currentLotId: bigint) =>
    post(`work-orders/${workOrderId}/lots:resize`).send({ lotSize, currentLotId: Number(currentLotId) });
  const filled = async (lotId: bigint): Promise<number> =>
    (await fx.http().get(`/api/trace/lots/${lotId}?withProgress=true`).set('Cookie', fx.cookie).expect(200)).body.lot.progress?.goodQty ?? 0;
  const results = (workOrderId: bigint) => prisma.production_result.count({ where: { work_order_id: workOrderId } });
  const range = (field: string, message: string) => [expect.objectContaining({ field, code: 'RANGE', message })];

  async function close(workOrderId: bigint): Promise<void> {
    const { version_no: version } = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } });
    await post(`work-orders/${workOrderId}:close`).set('If-Match', String(version))
      .send({ remainderDispositionCode: 'CARRY_OVER', reasonCode: 'MATERIAL_SHORTAGE' }).expect(200);
  }

  it('나눠 담은 합까지 세어 672까지만 받고, 다 찬 LOT 에는 하나도 더 담지 않는다', async () => {
    const { workOrderId, lots: [lot] } = await fx.releasedWorkOrder('x_10', 1344, 672);

    expect((await into(workOrderId, [lot.lot_id, 673]).expect(400)).body.errors).toEqual(range('lotAllocations', over(672)));
    await into(workOrderId, [lot.lot_id, 400]).expect(201);
    expect((await into(workOrderId, [lot.lot_id, 273]).expect(400)).body.errors).toEqual(range('lotAllocations', over(272)));
    await into(workOrderId, [lot.lot_id, 272]).expect(201);
    expect((await into(workOrderId, [lot.lot_id, 1]).expect(400)).body.errors).toEqual(range('lotAllocations', FULL));

    expect([await filled(lot.lot_id), await results(workOrderId)]).toEqual([672, 2]);
  });

  it('두 LOT 에 나눠 담을 때 하나만 넘어도 아무것도 저장하지 않는다', async () => {
    const { workOrderId, lots } = await fx.releasedWorkOrder('x_10', 1344, 672);

    expect((await into(workOrderId, [lots[0].lot_id, 100], [lots[1].lot_id, 673]).expect(400)).body.errors).toEqual(range('lotAllocations', over(672)));

    expect(await results(workOrderId)).toBe(0);
  });

  it('새 LOT 도 LOT 크기까지만 담고, 거절하면 LOT 을 남기지 않는다', async () => {
    const { workOrderId, lots } = await fx.releasedWorkOrder('x_10', 672, 672);
    await prisma.lot.deleteMany({ where: { lot_id: { in: lots.map((lot) => lot.lot_id) } } });
    const count = () => prisma.lot.count({ where: { source_type_code: 'WORK_ORDER', source_id: workOrderId } });

    expect((await save(workOrderId, { goodQty: 673, newLot: true }).expect(400)).body.errors).toEqual(range('goodQty', over(672)));
    expect([await count(), await results(workOrderId)]).toEqual([0, 0]);

    await save(workOrderId, { goodQty: 672, newLot: true }).expect(201);
    expect(await count()).toBe(1);
  });

  it('LOT 크기를 늘리면 늘린 만큼 더 담는다', async () => {
    const { workOrderId, lots: [lot] } = await fx.releasedWorkOrder('x_10', 1344, 500);
    await into(workOrderId, [lot.lot_id, 500]).expect(201);

    await resize(workOrderId, 600, lot.lot_id).expect(200);

    expect((await into(workOrderId, [lot.lot_id, 101]).expect(400)).body.errors).toEqual(range('lotAllocations', over(100)));
    await into(workOrderId, [lot.lot_id, 100]).expect(201);
  });

  it('정정도 늘어난 만큼만 더해 LOT 크기까지만 받는다', async () => {
    const { workOrderId, lots: [lot] } = await fx.releasedWorkOrder('x_10', 1344, 672);
    await into(workOrderId, [lot.lot_id, 400]).expect(201);
    const { body: second } = await into(workOrderId, [lot.lot_id, 200]).expect(201);

    expect((await correct(second.productionResultId, { goodQty: 273 }).expect(400)).body.errors).toEqual(range('goodQty', over(72)));
    await correct(second.productionResultId, { goodQty: 272 }).expect(201);

    expect(await filled(lot.lot_id)).toBe(672);
  });

  it('불량만 있던 실적을 양품으로 바꿀 때도 고른 LOT 의 크기를 넘지 못한다', async () => {
    const { workOrderId, lots: [lot] } = await fx.releasedWorkOrder('x_10', 1344, 672);
    await into(workOrderId, [lot.lot_id, 670]).expect(201);
    const { body: defect } = await save(workOrderId, { defectQty: 5 }).expect(201);

    const refused = await correct(defect.productionResultId, { goodQty: 5, defectQty: 0, lotId: Number(lot.lot_id) }).expect(400);

    expect(refused.body.errors).toEqual(range('goodQty', over(2)));
  });

  it('이 규칙이 생기기 전에 이미 넘긴 LOT 은 줄이는 정정만 받는다 — 줄인 뒤에도 넘어 있어도 된다', async () => {
    const { workOrderId, lots: [lot] } = await fx.releasedWorkOrder('x_10', 1344, 672);
    const { body: first } = await into(workOrderId, [lot.lot_id, 672]).expect(201);
    await prisma.lot.update({ where: { lot_id: lot.lot_id }, data: { initial_qty: 600 } });

    expect((await correct(first.productionResultId, { goodQty: 673 }).expect(400)).body.errors).toEqual(range('goodQty', FULL));
    await correct(first.productionResultId, { goodQty: 650 }).expect(201);

    expect(await filled(lot.lot_id)).toBe(650);
  });

  it('두 단말이 함께 담아 합이 넘으면 하나만 저장한다', async () => {
    const { workOrderId, lots: [lot] } = await fx.releasedWorkOrder('x_10', 1344, 672);

    const both = await Promise.all([1, 2].map(() => into(workOrderId, [lot.lot_id, 400])));

    expect(both.map((response) => response.status).sort()).toEqual([201, 400]);
    expect(await filled(lot.lot_id)).toBe(400);
  });

  it('앞 W/O 에서 이어받은 LOT 의 크기를 줄이는 것과 담는 것이 겹쳐도 담긴 수량이 크기를 넘지 않는다', async () => {
    const day = await fx.releasedWorkOrder('x_10', 672, 672);
    const lotId = day.lots[0].lot_id;
    await into(day.workOrderId, [lotId, 400]).expect(201);
    await close(day.workOrderId);
    const night = await fx.releasedWorkOrder('x_10', 672, 672);
    expect((await into(night.workOrderId, [lotId, 273]).expect(400)).body.errors).toEqual(range('lotAllocations', over(272)));

    // 다른 W/O 가 이 LOT 을 500 으로 줄이는 중에 실적이 들어온다 — 줄이기가 끝난 뒤의 크기로 판단해야 한다.
    const saving = await prisma.$transaction(async (tx) => {
      await tx.lot.update({ where: { lot_id: lotId }, data: { initial_qty: 500 } });
      const pending = into(night.workOrderId, [lotId, 272]).then((response) => response);
      await Promise.race([pending, new Promise((resolve) => setTimeout(resolve, 500))]);
      return { pending };
    });

    const { status, body } = await saving.pending;
    expect([status, body.errors]).toEqual([400, range('lotAllocations', over(100))]);
    expect(await filled(lotId)).toBe(400);
  });
});
