/**
 * 배포가 생산 LOT 을 만들지 않는다(사용자 결정 2026-12-29) — LOT 은 실적을 저장할 때 하나씩 생긴다. LOT 이 없는 동안에도 작업 시작 취소 ·
 * W/O 취소 · 마감 · PQC 판정이 되고, LOT 을 정하지 않은 양품은 어디에도 담기지 않은 채 남지 않게 거절한다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture, PopTerminal } from './support/final-close-fixture';
import { createItemInspectionPlan } from './support/item-inspection-plan-fixture';

const AT = '2026-11-25T03:00:00.000Z';

describe('LOT 없이 배포한 W/O (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;
  let pop: PopTerminal;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'NOLOT', ['P-02-06', 'W-02-06', 'W-01-01']);
    await fx.setup();
    pop = await fx.pop(`NOLOT-${fx.wip.next()}`, { can_start_work: true });
  }, 120_000);

  // 시험마다 같은 라인·품목이라, 앞 시험이 남긴 덜 찬 LOT 을 치운다.
  beforeEach(() => prisma.lot.updateMany({ where: { plant_id: fx.wip.ids.plant, completed_at: null }, data: { completed_at: new Date() } }));

  afterAll(async () => {
    await app.close();
  });

  const slots = (workOrderId: bigint) => prisma.lot.findMany({ where: { source_type_code: 'WORK_ORDER', source_id: workOrderId }, orderBy: { work_order_lot_seq: 'asc' } });
  const statusOf = async (workOrderId: bigint) => (await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } })).status_code;
  const post = (path: string) => fx.http().post(`/api/${path}`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID());

  const atTerminal = (path: string) => fx.http().post(`/api/production/${path}`).set('Idempotency-Key', randomUUID());

  async function released(orderQty = 2700, operation: 'x_10' | 'oth_10' = 'x_10'): Promise<bigint> {
    const workOrderId = await fx.wip.plannedWorkOrder(operation, orderQty);
    await fx.wip.release(workOrderId, 672).expect(200);
    await fx.wip.backdateRelease(workOrderId);
    expect(await slots(workOrderId)).toHaveLength(0);
    return workOrderId;
  }
  const save = (workOrderId: bigint, body: Record<string, unknown>) =>
    post('production/production-results').set('X-Worker-No', fx.wip.workerNo)
      .send({ workOrderId: Number(workOrderId), uomId: Number(fx.wip.ids.uom), resultSourceCode: 'MANUAL', occurredAt: AT, ...body });
  const complete = (lotId: bigint, body: Record<string, unknown> = {}) =>
    post(`trace/lots/${lotId}:complete`).set('X-Worker-No', fx.wip.workerNo).send({ businessDate: AT.slice(0, 10), occurredAt: AT, ...body });

  it('2,700개를 672 씩 채우면 LOT 다섯 개가 차례로 생기고, 마지막 12개는 미달로 완료하며, 마감은 정상이고 폐번이 없다', async () => {
    const workOrderId = await released();

    for (const goodQty of [672, 672, 672, 672]) {
      const { body } = await save(workOrderId, { goodQty, newLot: true }).expect(201);
      await complete(BigInt(body.lotAllocations[0].lotId)).expect(200);
    }
    const { body: last } = await save(workOrderId, { goodQty: 12, newLot: true }).expect(201);
    await complete(BigInt(last.lotAllocations[0].lotId), { completionVarianceReasonCode: 'EQUIPMENT_FAILURE' }).expect(200);

    const closed = await fx.close(workOrderId, {});
    expect([closed.status, closed.body.progress?.completionJudgmentCode]).toEqual([200, 'NORMAL']);
    expect((await slots(workOrderId)).map((lot) => [lot.work_order_lot_seq, lot.lifecycle_status_code])).toEqual([1, 2, 3, 4, 5].map((seq) => [seq, 'ACTIVE']));
  });

  it('LOT 을 정하지 않은 양품은 400 이고 아무것도 남지 않는다 — 불량만 있는 실적은 받는다', async () => {
    const workOrderId = await released();

    const { body } = await save(workOrderId, { goodQty: 10, defectQty: 1 }).expect(400);
    expect(body.errors).toEqual([expect.objectContaining({
      field: 'lotAllocations', code: 'REQUIRED', message: '양품을 담을 LOT 이 없습니다. 현재 LOT 을 다시 불러온 뒤 저장해 주세요.',
    })]);
    expect(await prisma.production_result.count({ where: { work_order_id: workOrderId } })).toBe(0);

    await save(workOrderId, { defectQty: 1 }).expect(201);
    expect(await slots(workOrderId)).toHaveLength(0);
  });

  it('LOT 이 하나도 없어도 작업 시작을 취소하고 W/O 를 취소할 수 있다', async () => {
    const workOrderId = await released();
    const session = await fx.asPop(atTerminal('work-sessions'), pop).send({ workOrderId: Number(workOrderId), startedAt: AT }).expect(201);
    await fx.asPop(atTerminal(`work-sessions/${session.body.workSessionId}:cancel-start`), pop).send().expect(204);

    await post(`production/work-orders/${workOrderId}:cancel`).set('If-Match', String(await fx.version(workOrderId))).send({ reasonCode: 'PLAN_CHANGE' }).expect(200);

    expect(await statusOf(workOrderId)).toBe('CANCELLED');
  });

  it('LOT 이 하나도 없는 W/O 를 이월로 마감할 수 있다', async () => {
    const workOrderId = await released();
    await save(workOrderId, { defectQty: 3 }).expect(201);

    const closed = await fx.close(workOrderId, { remainderDispositionCode: 'CARRY_OVER', reasonCode: 'MATERIAL_SHORTAGE' });

    expect([closed.status, await statusOf(workOrderId)]).toEqual([200, 'CLOSED']);
  });

  it('불량만 나와 LOT 이 없는 동안에도 PQC 불합격을 확정하고, 다시 합격한 뒤 만든 LOT 은 정상이다', async () => {
    await prisma.worker.update({ where: { worker_id: fx.wip.ids.workerId }, data: { app_user_id: fx.wip.ids.userId } });
    await createItemInspectionPlan(prisma, fx.wip.ids.itemOth, `NOLOT-PQC-${fx.run}`, 'PQC');
    const workOrderId = await released(2700, 'oth_10');
    await save(workOrderId, { defectQty: 5 }).expect(201);
    const request = await prisma.inspection_request.findFirstOrThrow({ where: { work_order_id: workOrderId, inspection_type_code: 'PQC' } });
    const judge = (overallJudgmentCode: string, qty: Record<string, number>, more: Record<string, unknown> = {}) => post('quality/inspection-results').send({
      inspectionRequestId: Number(request.inspection_request_id), inspectedQty: 5, acceptedQty: 0, rejectedQty: 0, heldQty: 0, ...qty,
      uomId: Number(fx.wip.ids.uom), inspectedAt: AT, statusCode: 'CONFIRMED', overallJudgmentCode, ...more,
    });

    const { body: rejected } = await judge('REJECTED', { rejectedQty: 5 }).expect(201);
    expect(await slots(workOrderId)).toHaveLength(0);
    await judge('ACCEPTED', { acceptedQty: 5 }, { previousResultId: rejected.inspectionResultId }).expect(201);
    await save(workOrderId, { goodQty: 672, newLot: true }).expect(201);
    expect((await slots(workOrderId)).map((lot) => lot.status_code)).toEqual(['NORMAL']);
  });
});
