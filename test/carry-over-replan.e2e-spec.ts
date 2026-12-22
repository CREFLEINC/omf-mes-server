/**
 * 이월 재편성(사용자 결정 2026-12-21) — 이월로 마감한 W/O 의 남은 수량(지시 − 양품)은 확정 계획량에서 빠져 다시 편성한다.
 * 같은 ERP W/O 에서 초과로 마감한 W/O 의 초과 생산은 이월 잔량에서 뺀다(사용자 결정 2026-12-22).
 * 품목 X(1공정)와 OTH(2공정 10·20). 계획·확정·배포·실적·마감은 API 로 탄다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture } from './support/final-close-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const PREFIX = 'COR21';
const CONTRACT = 'production-02생산실행.json';
const AT = '2026-12-01T01:00:00.000Z';
const UNDER = { reasonCode: 'EQUIPMENT_FAILURE' };

describe('이월 마감한 수량을 다시 편성한다 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, PREFIX, ['W-02-01', 'W-02-02', 'W-02-06']);
    await fx.setup();
    await prisma.bom.updateMany({ where: { bom_code: { in: [`${PREFIX}-BOM-X`, `${PREFIX}-BOM-OTH`] } }, data: { is_default: true } });
    await prisma.routing.updateMany({ where: { routing_code: { in: [`${PREFIX}-RT-X`, `${PREFIX}-RT-OTH`] } }, data: { is_default: true } });
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  const post = (path: string, body: object = {}, version?: number) => {
    const call = fx.http().post(`/api${path}`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.wip.workerNo);
    return (version === undefined ? call : call.set('If-Match', String(version))).send(body);
  };
  const get = async (path: string, query: Record<string, unknown> = {}) => (await fx.http().get(`/api${path}`).set('Cookie', fx.cookie).query(query).expect(200)).body;

  async function order(orderQty: number, item: 'X' | 'OTH' = 'X') {
    const source = await prisma.production_plan.findFirstOrThrow({ where: { plan_no: `${PREFIX}-PP-${item}` } });
    const row = await prisma.production_order.create({ data: {
      production_order_no: `${PREFIX}-${fx.run}-PO${fx.wip.next()}`, business_unit_id: fx.wip.ids.unit, plant_id: fx.wip.ids.plant,
      item_id: item === 'X' ? fx.wip.ids.itemX : fx.wip.ids.itemOth, order_qty: orderQty, uom_id: fx.uom, status_code: 'RECEIVED',
    } });
    return { id: row.production_order_id, no: row.production_order_no, bomId: source.bom_id, routingId: source.routing_id };
  }
  type Order = Awaited<ReturnType<typeof order>>;
  const plan = (target: Order, plannedQty: number) => post('/planning/production-plans', {
    productionOrderId: Number(target.id), planDate: '2027-01-11', plannedQty, uomId: Number(fx.uom), bomId: Number(target.bomId), routingId: Number(target.routingId),
  });
  /** 계획을 세워 확정한다 — 전개한 W/O 를 공정 순서로 낸다. */
  async function confirmed(target: Order, plannedQty: number) {
    const draft = (await plan(target, plannedQty).expect(201)).body;
    await post(`/planning/production-plans/${draft.productionPlanId}:confirm`, {}, draft.versionNo).expect(200);
    const works = await prisma.work_order.findMany({
      where: { production_plan_id: BigInt(draft.productionPlanId) }, orderBy: { routing_operation: { operation_seq: 'asc' } }, select: { work_order_id: true },
    });
    return { planId: Number(draft.productionPlanId), works: works.map((work) => work.work_order_id) };
  }
  const correct = (resultId: number, goodQty: number) => post(`/production/production-results/${resultId}:correct`, { reasonCode: 'MISENTRY', goodQty });
  /** 배포하고 양품 `good` 을 올린 뒤(`first` 를 주면 그 수량으로 올리고 `good` 으로 정정한다) 마감한다. 마지막 실적 id 를 낸다. */
  async function produced(workOrderId: bigint, good: number, disposition?: 'CARRY_OVER' | 'WRITE_OFF', reason: object = UNDER, first = good): Promise<number> {
    const place = fx.wip.ids.location;
    await prisma.work_order.update({ where: { work_order_id: workOrderId }, data: {
      production_line_id: fx.wip.ids.line, default_wip_location_id: place, default_fg_location_id: place, default_scrap_location_id: place,
    } });
    await post(`/production/work-orders/${workOrderId}:release`, { lotSize: 1000 }, await fx.version(workOrderId)).expect(200);
    await fx.wip.backdateRelease(workOrderId);
    const [slot] = await fx.wip.slots(workOrderId);
    let result = await fx.wip.result(workOrderId, slot.lot_id, first, AT).expect(201);
    if (first !== good) result = await correct(result.body.productionResultId, good).expect(201);
    const closed = await fx.close(workOrderId, disposition === undefined ? reason as Record<string, unknown> : { ...reason, remainderDispositionCode: disposition });
    expect(closed.status).toBe(200);
    return Number(result.body.productionResultId);
  }
  const detail = (target: Order) => get(`/planning/production-orders/${target.id}`);
  const quantities = async (target: Order) => {
    const { confirmedPlanQty, draftPlanQty, carriedOverQty, remainingQty, planStatusCode } = await detail(target);
    return { confirmedPlanQty, draftPlanQty, carriedOverQty, remainingQty, planStatusCode };
  };
  const proposal = async (target: Order) => (await get('/planning/production-orders:plan-proposals', { productionOrderIds: String(target.id) })).items[0];

  it('100 중 80 을 만들고 이월 마감 → 20 만 다시 편성·확정된다(21 은 400) — 새 W/O 를 취소하면 남은 수량이 돌아온다', async () => {
    const target = await order(100);
    const first = await confirmed(target, 100);
    expect((await plan(target, 1)).body.errors[0].code).toBe('PLAN_QTY_EXCEEDS_ORDER');
    await produced(first.works[0], 80, 'CARRY_OVER');
    const open = { confirmedPlanQty: 80, draftPlanQty: 0, carriedOverQty: 20, remainingQty: 20, planStatusCode: 'PARTIAL' };
    expect(await quantities(target)).toEqual(open);

    const refused = await plan(target, 21);
    expect([refused.status, refused.body.errors[0]]).toEqual([400, expect.objectContaining({ field: 'plannedQty', code: 'PLAN_QTY_EXCEEDS_ORDER' })]);
    const again = await confirmed(target, 20);
    expect(await quantities(target)).toEqual({ confirmedPlanQty: 100, draftPlanQty: 0, carriedOverQty: 20, remainingQty: 0, planStatusCode: 'PLANNED' });
    expect((await plan(target, 1)).status).toBe(400);

    await post(`/production/work-orders/${again.works[0]}:cancel`, { reasonCode: 'PLAN_CHANGE' }, await fx.version(again.works[0])).expect(200);
    expect(await quantities(target)).toEqual(open);
  });

  it('소멸·정상·초과 마감은 지금처럼 다시 편성할 수 없다', async () => {
    const cases: [number, 'WRITE_OFF' | undefined, object][] = [[80, 'WRITE_OFF', UNDER], [100, undefined, {}], [110, undefined, { reasonCode: 'OVER_PRODUCTION' }]];
    for (const [good, disposition, reason] of cases) {
      const target = await order(100);
      await produced((await confirmed(target, 100)).works[0], good, disposition, reason);
      expect(await quantities(target)).toEqual({ confirmedPlanQty: 100, draftPlanQty: 0, carriedOverQty: 0, remainingQty: 0, planStatusCode: 'PLANNED' });
      expect((await plan(target, 1)).status).toBe(400);
    }
  });

  it('W/O 지시수량을 계획보다 늘렸어도 계획 수량까지만 돌아온다', async () => {
    const target = await order(100);
    const { works: [workOrderId] } = await confirmed(target, 100);
    await fx.http().put(`/api/production/work-orders/${workOrderId}`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
      .set('If-Match', String(await fx.version(workOrderId))).send({ orderQty: 150 }).expect(200);
    await produced(workOrderId, 20, 'CARRY_OVER');
    expect(await quantities(target)).toMatchObject({ confirmedPlanQty: 0, carriedOverQty: 100, remainingQty: 100 });
  });

  it('정정한 실적은 정정본만 센다 — 마감한 뒤에는 정정이 막혀 이월 잔량이 바뀌지 않는다', async () => {
    const target = await order(100);
    const resultId = await produced((await confirmed(target, 100)).works[0], 80, 'CARRY_OVER', UNDER, 70);
    const open = { confirmedPlanQty: 80, carriedOverQty: 20, remainingQty: 20 };
    expect(await quantities(target)).toMatchObject(open);

    const refused = await correct(resultId, 90);
    expect([refused.status, refused.body.errors[0].code]).toEqual([400, 'STATE_LOCKED']);
    expect(await quantities(target)).toMatchObject(open);
  });

  it('공정이 둘이면 마지막 공정의 이월만 센다 — 재작업 W/O 의 이월은 세지 않는다', async () => {
    const target = await order(100, 'OTH');
    const { works: [front, last] } = await confirmed(target, 100);
    await produced(front, 70, 'CARRY_OVER');
    expect(await quantities(target)).toMatchObject({ confirmedPlanQty: 100, carriedOverQty: 0, remainingQty: 0 });
    await produced(last, 60, 'CARRY_OVER');
    expect(await quantities(target)).toMatchObject({ confirmedPlanQty: 60, carriedOverQty: 40, remainingQty: 40 });

    const rework = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: last } });
    await prisma.work_order.create({ data: {
      work_order_no: `${PREFIX}-${fx.run}-RW${fx.wip.next()}`, production_plan_id: rework.production_plan_id, routing_operation_id: rework.routing_operation_id,
      item_id: rework.item_id, order_qty: 10, uom_id: rework.uom_id, work_order_type_code: 'REWORK', status_code: 'CLOSED', closed_at: new Date(), completed_at: new Date(),
      close_disposition_code: 'CARRY_OVER', close_judgment_code: 'UNDER',
    } });
    expect(await quantities(target)).toMatchObject({ confirmedPlanQty: 60, carriedOverQty: 40, remainingQty: 40 });
  });

  it('이월 잔량은 같은 ERP W/O 의 정상 마감 초과를 뺀 값이다 — 목록·상세·칩·계획 제안·등록 검사가 같다', async () => {
    const target = await order(200);
    const short = await confirmed(target, 100);
    const over = await confirmed(target, 100);
    await produced(short.works[0], 60, 'CARRY_OVER');
    await produced(over.works[0], 115, undefined, { reasonCode: 'OVER_PRODUCTION' });

    const open = { confirmedPlanQty: 175, carriedOverQty: 25, overProducedQty: 15, remainingQty: 25 };
    const body = await detail(target);
    expect(body).toMatchObject(open);
    expect(contractValidator(CONTRACT, 'GET /planning/production-orders/{productionOrderId}')(body)).toBe(true);
    const listed = (await get('/planning/production-orders', { q: target.no, worklistState: 'ACTION_REQUIRED', planStatusCode: 'PARTIAL' })).items;
    expect(listed).toEqual([expect.objectContaining({ ...open, autoPlan: { status: 'NEEDS_REVIEW', reasons: ['QTY_REMAINING'] } })]);
    expect((await get(`/planning/production-plans/${short.planId}`)).carriedOverQty).toBe(40);
    expect(await proposal(target)).toMatchObject({ kind: 'NEW_PLAN', confirmedPlanQty: 175, remainingQty: 25 });
    expect((await plan(target, 26)).status).toBe(400);
    await confirmed(target, 25);
    expect(await detail(target)).toMatchObject({ carriedOverQty: 25, remainingQty: 0, planStatusCode: 'PLANNED' });
  });

  it('초과를 빼 잔량이 0 이 되면 계획완료이고 조치 필요가 아니다', async () => {
    const target = await order(200);
    const short = await confirmed(target, 100);
    const over = await confirmed(target, 100);
    await produced(short.works[0], 90, 'CARRY_OVER');
    await produced(over.works[0], 130, undefined, { reasonCode: 'OVER_PRODUCTION' });
    expect(await detail(target)).toMatchObject({
      confirmedPlanQty: 200, carriedOverQty: 0, overProducedQty: 10, remainingQty: 0, planStatusCode: 'PLANNED', worklistState: 'RELEASED', autoPlan: { status: 'DONE' },
    });
    expect((await plan(target, 1)).status).toBe(400);
  });

  it('진행 중 W/O·재작업 W/O·앞 공정 W/O 의 초과는 빼지 않는다', async () => {
    const target = await order(200, 'OTH');
    const short = await confirmed(target, 100);
    const over = await confirmed(target, 100);
    const open = { confirmedPlanQty: 160, carriedOverQty: 40, overProducedQty: 0, remainingQty: 40 };
    await produced(short.works[0], 100, undefined, {});
    await produced(short.works[1], 60, 'CARRY_OVER');
    await produced(over.works[0], 120, undefined, { reasonCode: 'OVER_PRODUCTION' });
    expect(await detail(target)).toMatchObject(open);

    const last = over.works[1];
    await produced(last, 110, undefined, { reasonCode: 'OVER_PRODUCTION' });
    expect(await detail(target)).toMatchObject({ carriedOverQty: 30, overProducedQty: 10 });
    const closed = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: last } });
    // 마감한 W/O 는 고칠 수 없어(불변 트리거) 상태·유형만 다른 W/O 를 같은 계획에 만들고 실적을 옮겨 본다.
    for (const [type, status] of [['NORMAL', 'IN_PROGRESS'], ['REWORK', 'CLOSED']] as const) {
      const other = await prisma.work_order.create({ data: {
        work_order_no: `${PREFIX}-${fx.run}-OV${fx.wip.next()}`, production_plan_id: closed.production_plan_id, routing_operation_id: closed.routing_operation_id,
        item_id: closed.item_id, order_qty: 1, uom_id: closed.uom_id, work_order_type_code: type, status_code: status,
        ...(status === 'CLOSED' ? { closed_at: new Date(), completed_at: new Date(), close_judgment_code: 'OVER' } : {}),
      } });
      const source = await prisma.production_result.findFirstOrThrow({ where: { work_order_id: last } });
      const { production_result_id: _id, ...row } = source;
      await prisma.production_result.create({ data: { ...row, production_result_no: `${PREFIX}-${fx.run}-PR${fx.wip.next()}`, idempotency_key: randomUUID(), work_order_id: other.work_order_id } as never });
      expect(await detail(target)).toMatchObject({ carriedOverQty: 30, overProducedQty: 10 });
    }
  });

  it('목록·필터·생산계획·계획 제안·자동 계획 상태가 같은 수량을 낸다', async () => {
    const target = await order(100);
    const { planId, works } = await confirmed(target, 100);
    await produced(works[0], 80, 'CARRY_OVER');

    const rows = async (query: Record<string, unknown>) => (await get('/planning/production-orders', { q: target.no, ...query })).items as Record<string, unknown>[];
    expect(await rows({})).toEqual([expect.objectContaining({
      confirmedPlanQty: 80, carriedOverQty: 20, remainingQty: 20, planStatusCode: 'PARTIAL', worklistState: 'ACTION_REQUIRED', worklistReasons: [{ code: 'PLAN_QTY_REMAINING', workOrderCount: 0 }],
      autoPlan: { status: 'NEEDS_REVIEW', reasons: ['QTY_REMAINING'] },
    })]);
    const listed = await Promise.all([{ planStatusCode: 'PARTIAL' }, { planStatusCode: 'PLANNED' }, { worklistState: 'ACTION_REQUIRED' }, { worklistState: 'RELEASED' }]
      .map(async (query) => (await rows(query)).length));
    expect(listed).toEqual([1, 0, 1, 0]);
    expect(contractValidator(CONTRACT, 'GET /planning/production-orders/{productionOrderId}')(await detail(target))).toBe(true);

    const planView = await get(`/planning/production-plans/${planId}`);
    expect(contractValidator(CONTRACT, 'GET /planning/production-plans/{productionPlanId}')(planView)).toBe(true);
    expect(planView).toMatchObject({ plannedQty: 100, carriedOverQty: 20 });

    expect(await proposal(target)).toMatchObject({ kind: 'NEW_PLAN', confirmedPlanQty: 80, remainingQty: 20, plans: [{ proposedQty: 20 }] });
    await confirmed(target, 20);
    expect(await proposal(target)).toMatchObject({ kind: 'KEEP_CONFIRMED', remainingQty: 0, plans: [] });
  });

  it('제안을 본 뒤 이월로 마감하면 확정이 409 PROPOSAL_CHANGED(plans) 다', async () => {
    const target = await order(100);
    const { works } = await confirmed(target, 60);
    const seen = await proposal(target);
    await produced(works[0], 50, 'CARRY_OVER');

    const place = Number(fx.wip.ids.location);
    const response = await post(`/planning/production-orders/${target.id}:confirm-plan-proposal`, {
      basis: seen.basis,
      plans: seen.plans.map((row: Record<string, unknown> & { workOrders: Record<string, unknown>[] }) => ({
        proposalPlanKey: row.proposalPlanKey, planDate: row.planDate, planDateSourceCode: row.planDateSourceCode, plannedQty: row.proposedQty,
        bomId: row.bomId, routingId: row.routingId, plannedLineId: null, plannedShiftId: null,
        workOrders: row.workOrders.map(({ routingOperationId }) => ({
          routingOperationId, productionLineId: Number(fx.wip.ids.line), plannedEquipmentId: null, plannedMoldId: null, plannedTimeSourceCode: 'SYSTEM',
          defaultFgLocationId: place, defaultScrapLocationId: place,
        })),
      })),
    });
    expect([response.status, response.body.code, response.body.proposalChanges?.map((change: { basis: string }) => change.basis)]).toEqual([409, 'PROPOSAL_CHANGED', ['plans']]);
    expect(response.body.currentProposal).toMatchObject({ confirmedPlanQty: 50, remainingQty: 50 });
  });
});
