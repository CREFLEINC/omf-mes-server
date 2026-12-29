/**
 * 원래 LOT 을 쓰는 재작업 W/O(사용자 결정 2026-12-17) — OQC 불합격에서 난 재작업은 새 LOT 을 만들지 않고 BOM 자재를 요청하지 않으며,
 * 실적이 재고를 움직이지 않고 W/O 수량을 넘지 못한다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { InProcessPlace, ensureInProcessWarehouse } from './support/in-process-fixture';
import { WipLotFixture } from './support/wip-lot-fixture';

describe('재작업 W/O — 원래 LOT 유지 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: WipLotFixture;
  let place: InProcessPlace;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new WipLotFixture(app, prisma, 'RWKLOT', ['W-02-05-FINAL']);
    await fx.setup();
    place = await ensureInProcessWarehouse(prisma, fx);
  });

  afterAll(async () => {
    await app.close();
  });

  /** 25개가 재공에 있는 LOT 과, 그 LOT 의 불합격(`inspectionTypeCode` 의뢰 · null 이면 사람이 등록한 부적합)에서 난 재작업 W/O(배포 전). */
  async function rework(inspectionTypeCode: 'OQC' | null): Promise<{ workOrderId: bigint; lotId: bigint }> {
    const source = await fx.releasedWorkOrder('x_10', 25);
    const lotId = source.lots[0].lot_id;
    await fx.result(source.workOrderId, lotId, 25, '2026-12-16T03:00:00.000Z').expect(201);
    const no = `${fx.prefix}-${fx.run}-${fx.next()}`;
    const base = { item_id: fx.ids.itemX, uom_id: fx.ids.uom };
    const request = inspectionTypeCode === null ? null : await prisma.inspection_request.create({ data: {
      ...base, inspection_request_no: `${no}-IR`, inspection_type_code: inspectionTypeCode, target_type_code: 'LOT', target_id: lotId, lot_id: lotId,
      target_qty: 25, status_code: 'COMPLETED', requested_at: new Date(),
    } });
    const nonconformance = await prisma.nonconformance.create({ data: {
      nonconformance_no: `${no}-NC`, item_id: fx.ids.itemX, work_order_id: source.workOrderId, inspection_request_id: request?.inspection_request_id ?? null,
      severity_code: 'MAJOR', description: '불합격', status_code: 'PENDING_DECISION', opened_at: new Date(),
    } });
    const workOrderId = await fx.plannedWorkOrder('x_10', 25);
    await prisma.work_order.update({ where: { work_order_id: workOrderId }, data: {
      work_order_type_code: 'REWORK', rework_source_nonconformance_id: nonconformance.nonconformance_id, rework_source_lot_id: lotId,
    } });
    return { workOrderId, lotId };
  }

  async function released(inspectionTypeCode: 'OQC' | null = 'OQC') {
    const made = await rework(inspectionTypeCode);
    await fx.release(made.workOrderId, 25).expect(200);
    await fx.backdateRelease(made.workOrderId);
    return made;
  }

  const post = (path: string, body: object) => fx.http().post(`/api/production/${path}`)
    .set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.workerNo).send(body);
  const record = (workOrderId: bigint, quantities: Record<string, unknown>) => post('production-results', {
    workOrderId: Number(workOrderId), uomId: Number(fx.ids.uom), resultSourceCode: 'MANUAL', occurredAt: '2026-12-17T03:00:00.000Z', ...quantities,
  });
  const correct = (resultId: number, body: object) => post(`production-results/${resultId}:correct`, { reasonCode: 'ACTUAL_QTY_DIFF', ...body });
  const stocks = async () => (await prisma.inventory_balance.findMany({
    where: { item_id: fx.ids.itemX, on_hand_qty: { gt: 0 } }, orderBy: { inventory_balance_id: 'asc' }, select: { lot_id: true, location_id: true, on_hand_qty: true },
  })).map((row) => [row.lot_id, row.location_id, Number(row.on_hand_qty)]);
  const issueRequests = (workOrderId: bigint) => prisma.material_issue_request.count({ where: { work_order_id: workOrderId } });
  const pqcRequests = (workOrderId: bigint) => prisma.inspection_request.count({ where: { work_order_id: workOrderId, inspection_type_code: 'PQC' } });

  it('배포해도 새 LOT · 재공 위치 · 자재 출고 요청 · PQC 의뢰가 생기지 않고 소모 대조 대상이 아니다', async () => {
    const { workOrderId } = await rework('OQC');
    const preview = await fx.http().get(`/api/production/work-orders/${workOrderId}/material-requirements`).set('Cookie', fx.cookie).expect(200);
    await fx.release(workOrderId, 25).expect(200);

    expect(preview.body.items).toEqual([]);
    expect(await fx.slots(workOrderId)).toEqual([]);
    expect(await issueRequests(workOrderId)).toBe(0);
    expect(await pqcRequests(workOrderId)).toBe(0);
    expect(await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } }))
      .toMatchObject({ status_code: 'RELEASED', in_process_location_id: null, consumption_reconcile: false });
    // 같은 품목의 양산 W/O 는 그대로 LOT 과 PQC 의뢰를 만들고 자재를 요청한다.
    const normal = await fx.releasedWorkOrder('x_10', 25);
    expect(normal.lots).toHaveLength(1);
    expect(await issueRequests(normal.workOrderId)).toBe(1);
    expect(await pqcRequests(normal.workOrderId)).toBe(1);
  });

  it('사람이 등록한 부적합에서 난 재작업 W/O 는 새 LOT 을 만든다 · 자재는 요청하지 않는다', async () => {
    const { workOrderId } = await released(null);

    const slots = await fx.slots(workOrderId);
    expect(slots).toHaveLength(1);
    expect(await issueRequests(workOrderId)).toBe(0);
    await fx.result(workOrderId, slots[0].lot_id, 20, '2026-12-17T03:00:00.000Z').expect(201);
    expect((await record(workOrderId, { defectQty: 5 }).expect(201)).body.reworkSplit).toBeNull();
  });

  it('양품 실적을 등록해도 재고가 그대로다 — 원래 LOT 25 만 있다', async () => {
    const { workOrderId, lotId } = await released();
    const before = await stocks();
    expect(before).toContainEqual([lotId, place.locationId, 25]);

    const { body } = await record(workOrderId, { goodQty: 25 }).expect(201);

    expect(body.lotAllocations).toEqual([]);
    expect(await stocks()).toEqual(before);
  });

  it('이 규칙 전에 배포돼 생산 LOT 이 있는 재작업 W/O 도 그 LOT 에 담지 않는다 — 담으면 같은 제품이 두 번 잡힌다', async () => {
    const { workOrderId } = await released();
    const own = await prisma.lot.create({ data: {
      lot_no: `${fx.prefix}-${fx.run}-OWN${fx.next()}`, item_id: fx.ids.itemX, lot_type_code: 'PRODUCTION', plant_id: fx.ids.plant, initial_qty: 25,
      uom_id: fx.ids.uom, source_type_code: 'WORK_ORDER', source_id: workOrderId, status_code: 'INSPECTION_PENDING', lifecycle_status_code: 'WAITING', work_order_lot_seq: 1,
    } });

    const { body } = await record(workOrderId, { goodQty: 25 }).expect(201);

    expect(body.lotAllocations).toEqual([]);
    expect(await prisma.production_result_lot_allocation.count({ where: { lot_id: own.lot_id } })).toBe(0);
  });

  it('LOT 을 골라 보내거나 새로 만들라고 하면 400 이고 실적이 남지 않는다', async () => {
    const { workOrderId, lotId } = await released();

    const { body } = await record(workOrderId, { goodQty: 25, lotAllocations: [{ lotId: Number(lotId), allocatedQty: 25 }] }).expect(400);

    expect(body.errors[0]).toMatchObject({ field: 'lotAllocations', code: 'INVALID' });
    expect(body.errors[0].message).toContain('원래 LOT');
    const made = await record(workOrderId, { goodQty: 25, newLot: true }).expect(400);
    expect(made.body.errors[0]).toMatchObject({ field: 'newLot', code: 'STATE_LOCKED', message: '이 W/O 에는 LOT 을 새로 만들 수 없습니다.' });
    expect(await prisma.production_result.count({ where: { work_order_id: workOrderId } })).toBe(0);
  });

  it('나눠 등록한 실적의 합(불량 · 보류 · 폐기 포함)이 W/O 수량을 넘으면 400 이다', async () => {
    const { workOrderId } = await released();
    await record(workOrderId, { goodQty: 10, defectQty: 5, scrapQty: 2 }).expect(201);

    const { body } = await record(workOrderId, { goodQty: 8, holdQty: 1 }).expect(400);

    expect(body.errors[0]).toMatchObject({ field: 'goodQty', code: 'RANGE' });
    expect(body.errors[0].message).toContain('수량은 8입니다');
    await record(workOrderId, { goodQty: 7, holdQty: 1 }).expect(201);
  });

  it('정정은 원본을 빼고 센다 — 양품 수량을 고칠 때 LOT 을 고르지 않고 재고도 그대로다', async () => {
    const { workOrderId } = await released();
    const { body: first } = await record(workOrderId, { goodQty: 20 }).expect(201);
    const before = await stocks();

    expect((await correct(first.productionResultId, { goodQty: 26 }).expect(400)).body.errors[0]).toMatchObject({ field: 'goodQty', code: 'RANGE' });
    const { body } = await correct(first.productionResultId, { goodQty: 25 }).expect(201);

    expect(body).toMatchObject({ goodQty: 25, defectQty: 0, lotAllocations: [] });
    expect(await stocks()).toEqual(before);
  });

  it('단위가 W/O 와 다른 실적은 400 이다', async () => {
    const { workOrderId } = await released();
    const other = await prisma.uom.findFirstOrThrow({ where: { uom_id: { not: fx.ids.uom } } });

    const { body } = await record(workOrderId, { goodQty: 1, uomId: Number(other.uom_id) }).expect(400);

    expect(body.errors[0]).toMatchObject({ field: 'uomId', code: 'INVALID' });
  });

  it('실적이 W/O 수량에 모자라면 마감도 최종 마감도 막고, 남은 수량을 불량으로 채우면 마감한다', async () => {
    const { workOrderId } = await released();
    await record(workOrderId, { goodQty: 20 }).expect(201);
    const close = async (action: string) => post(`work-orders/${workOrderId}:${action}`, { reasonCode: 'EQUIPMENT_FAILURE', remainderDispositionCode: 'WRITE_OFF' })
      .set('If-Match', String((await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } })).version_no));

    for (const action of ['close', 'finalize']) {
      const refused = await close(action);
      expect([refused.status, refused.body.errors?.[0]]).toEqual([400, expect.objectContaining({ code: 'STATE_LOCKED', message: expect.stringContaining('5만큼 모자라') })]);
    }
    await record(workOrderId, { defectQty: 5 }).expect(201);
    const closed = await close('close');
    expect(closed.body.errors).toBeUndefined();
    expect((await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } })).status_code).toBe('CLOSED');
  });

  it('자재 없이 마감하고 최종 마감한다', async () => {
    const { workOrderId } = await released();
    await record(workOrderId, { goodQty: 25 }).expect(201);
    const { version_no: version } = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } });

    const response = await post(`work-orders/${workOrderId}:finalize`, {}).set('If-Match', String(version));

    expect([response.status, response.body.code]).toEqual([200, undefined]);
    expect(await prisma.work_order_final_close.count({ where: { work_order_id: workOrderId } })).toBe(1);
  });

  /** 연동(flowtrack)이 세운 계획 — 재작업 W/O 는 원래 W/O 의 계획을 물려받는다. */
  async function onAutomaticPlan(workOrderId: bigint, run: () => Promise<void>): Promise<void> {
    const { production_plan_id: planId } = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } });
    const mark = (created_automatically: boolean) => prisma.production_plan.update({ where: { production_plan_id: planId as bigint }, data: { created_automatically } });
    await mark(true);
    try {
      await run();
    } finally {
      await mark(false);
    }
  }
  const act = async (workOrderId: bigint, action: 'close' | 'finalize') => {
    const { version_no: version } = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } });
    return post(`work-orders/${workOrderId}:${action}`, {}).set('If-Match', String(version));
  };

  it('자동 계획의 재작업 W/O 는 첫 실적에 진행으로 바뀌고 관리웹에서 마감·최종 마감한다', async () => {
    const { workOrderId } = await released();
    await onAutomaticPlan(workOrderId, async () => {
      await record(workOrderId, { goodQty: 25 }).expect(201);
      expect((await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } })).status_code).toBe('IN_PROGRESS');
      for (const action of ['close', 'finalize'] as const) {
        const response = await act(workOrderId, action);
        expect([action, response.status, response.body.errors]).toEqual([action, 200, undefined]);
      }
    });
    expect(await prisma.work_order_final_close.count({ where: { work_order_id: workOrderId } })).toBe(1);
  });

  it('재작업이 아닌 자동 계획 W/O 는 전처럼 flowtrack 에서만 마감한다', async () => {
    const { workOrderId, lots } = await fx.releasedWorkOrder('x_10', 25);
    await onAutomaticPlan(workOrderId, async () => {
      await fx.result(workOrderId, lots[0].lot_id, 25, '2026-12-17T03:00:00.000Z').expect(201);
      const refused = await act(workOrderId, 'close');
      expect([refused.status, refused.body.errors[0].message]).toEqual([400, expect.stringContaining('flowtrack 에서 마감합니다')]);
    });
  });

  it('앞 공정이 있는 재작업 W/O 는 반제품을 투입하지 않아도 최종 마감한다', async () => {
    const workOrderId = await fx.plannedWorkOrder('abc1_20', 25);
    await prisma.work_order.update({ where: { work_order_id: workOrderId }, data: { work_order_type_code: 'REWORK' } });
    await fx.release(workOrderId, 25).expect(200);
    await fx.backdateRelease(workOrderId);
    const [slot] = await fx.slots(workOrderId);
    await fx.result(workOrderId, slot.lot_id, 25, '2026-12-17T03:00:00.000Z').expect(201);

    const response = await act(workOrderId, 'finalize');

    expect([response.status, response.body.errors]).toEqual([200, undefined]);
  });
});
