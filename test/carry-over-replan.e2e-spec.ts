/**
 * ERP W/O 의 수량은 실제 만든 양으로 센다(사용자 결정 2026-12-24) — 확정 계획량 = 만든 수량 + 만들 예정 + 소멸.
 * 이월로 덜 만든 만큼 남은 수량이 늘고(2026-12-21), 더 만든 만큼 준다(초과 전부 · 진행 중 포함).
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
import { preIssueLots } from './support/pre-issued-lots';

const PREFIX = 'COR21';
const CONTRACT = 'production-02생산실행.json';
const AT = '2026-12-01T01:00:00.000Z';
const UNDER = { reasonCode: 'EQUIPMENT_FAILURE' };

describe('ERP W/O 수량을 만든 양으로 센다 (e2e)', () => {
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
  /** 라인 · 기본 위치를 채워 배포한다. */
  async function released(workOrderId: bigint): Promise<void> {
    const place = fx.wip.ids.location;
    await prisma.work_order.update({ where: { work_order_id: workOrderId }, data: {
      production_line_id: fx.wip.ids.line, default_wip_location_id: place, default_fg_location_id: place, default_scrap_location_id: place,
    } });
    await post(`/production/work-orders/${workOrderId}:release`, { lotSize: 1000 }, await fx.version(workOrderId)).expect(200);
    await preIssueLots(app, workOrderId);
    // 만들 때부터 LOT 크기만큼 담는 LOT 이다 — 지시보다 더 만든 양도 한 LOT 에 담는다.
    await prisma.lot.updateMany({ where: { source_type_code: 'WORK_ORDER', source_id: workOrderId }, data: { initial_qty: 1000 } });
    await fx.wip.backdateRelease(workOrderId);
  }
  /** 배포한 W/O 에 양품 `good` 을 올린다 — 실적 id 를 낸다. */
  async function reported(workOrderId: bigint, good: number): Promise<number> {
    const [slot] = await fx.wip.slots(workOrderId);
    return Number((await fx.wip.result(workOrderId, slot.lot_id, good, AT).expect(201)).body.productionResultId);
  }
  /** 배포하고 양품 `good` 을 올린다 — 마감하지 않는다. */
  async function started(workOrderId: bigint, good: number): Promise<number> {
    await released(workOrderId);
    return reported(workOrderId, good);
  }
  /** 양품 `good` 을 올리고(`first` 를 주면 그 수량으로 올리고 `good` 으로 정정한다) 마감한다. 마지막 실적 id 를 낸다. */
  async function produced(workOrderId: bigint, good: number, disposition?: 'CARRY_OVER' | 'WRITE_OFF', reason: object = UNDER, first = good): Promise<number> {
    let resultId = await started(workOrderId, first);
    if (first !== good) resultId = Number((await correct(resultId, good).expect(201)).body.productionResultId);
    const closed = await fx.close(workOrderId, disposition === undefined ? reason as Record<string, unknown> : { ...reason, remainderDispositionCode: disposition });
    expect(closed.status).toBe(200);
    return resultId;
  }
  const OVER = { reasonCode: 'OVER_PRODUCTION' };
  const detail = (target: Order) => get(`/planning/production-orders/${target.id}`);
  const quantities = async (target: Order) => {
    const { confirmedPlanQty, producedQty, openWorkOrderQty, writtenOffQty, draftPlanQty, remainingQty, planStatusCode } = await detail(target);
    return { confirmedPlanQty, producedQty, openWorkOrderQty, writtenOffQty, draftPlanQty, remainingQty, planStatusCode };
  };
  const proposal = async (target: Order) => (await get('/planning/production-orders:plan-proposals', { productionOrderIds: String(target.id) })).items[0];
  /** 같은 계획 · 같은 공정에 유형 · 상태만 다른 W/O 를 만들고 `from` 의 실적을 옮겨 붙인다 — 마감한 W/O 는 고칠 수 없다(불변 트리거). */
  async function sibling(from: bigint, type: 'NORMAL' | 'REWORK', status: 'IN_PROGRESS' | 'CLOSED', orderQty: number) {
    const base = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: from } });
    const other = await prisma.work_order.create({ data: {
      work_order_no: `${PREFIX}-${fx.run}-SB${fx.wip.next()}`, production_plan_id: base.production_plan_id, routing_operation_id: base.routing_operation_id,
      item_id: base.item_id, order_qty: orderQty, uom_id: base.uom_id, work_order_type_code: type, status_code: status,
      ...(status === 'CLOSED' ? { closed_at: new Date(), completed_at: new Date(), close_judgment_code: 'UNDER', close_disposition_code: 'WRITE_OFF' } : {}),
    } });
    const { production_result_id: _id, ...row } = await prisma.production_result.findFirstOrThrow({ where: { work_order_id: from } });
    await prisma.production_result.create({ data: { ...row, production_result_no: `${PREFIX}-${fx.run}-PR${fx.wip.next()}`, idempotency_key: randomUUID(), work_order_id: other.work_order_id } as never });
  }

  it('이월 마감 80/100 은 남은 수량 20, 소멸 마감이면 소멸 20 · 남은 수량 0', async () => {
    const target = await order(100);
    const first = await confirmed(target, 100);
    expect(await quantities(target)).toEqual({ confirmedPlanQty: 100, producedQty: 0, openWorkOrderQty: 100, writtenOffQty: 0, draftPlanQty: 0, remainingQty: 0, planStatusCode: 'PLANNED' });
    expect((await plan(target, 1)).body.errors[0].code).toBe('PLAN_QTY_EXCEEDS_ORDER');
    await produced(first.works[0], 80, 'CARRY_OVER');
    const open = { confirmedPlanQty: 80, producedQty: 80, openWorkOrderQty: 0, writtenOffQty: 0, draftPlanQty: 0, remainingQty: 20, planStatusCode: 'PARTIAL' };
    expect(await quantities(target)).toEqual(open);

    const refused = await plan(target, 21);
    expect([refused.status, refused.body.errors[0]]).toEqual([400, expect.objectContaining({ field: 'plannedQty', code: 'PLAN_QTY_EXCEEDS_ORDER' })]);
    const again = await confirmed(target, 20);
    expect(await quantities(target)).toEqual({ ...open, confirmedPlanQty: 100, openWorkOrderQty: 20, remainingQty: 0, planStatusCode: 'PLANNED' });
    expect((await plan(target, 1)).status).toBe(400);
    // 새 W/O 를 취소하면 그 계획은 세지 않는다 — 남은 수량이 돌아온다.
    await post(`/production/work-orders/${again.works[0]}:cancel`, { reasonCode: 'PLAN_CHANGE' }, await fx.version(again.works[0])).expect(200);
    expect(await quantities(target)).toEqual(open);

    const writtenOff = await order(100);
    await produced((await confirmed(writtenOff, 100)).works[0], 80, 'WRITE_OFF');
    expect(await quantities(writtenOff)).toEqual({ confirmedPlanQty: 100, producedQty: 80, openWorkOrderQty: 0, writtenOffQty: 20, draftPlanQty: 0, remainingQty: 0, planStatusCode: 'PLANNED' });
    expect((await plan(writtenOff, 1)).status).toBe(400);
  });

  it('초과가 모자란 양보다 많아도 전부 센다 — 이월 20 · 초과 50 이면 남은 수량 −30', async () => {
    const target = await order(200);
    const short = await confirmed(target, 100);
    const over = await confirmed(target, 100);
    await produced(short.works[0], 80, 'CARRY_OVER');
    await produced(over.works[0], 150, undefined, OVER);
    expect(await detail(target)).toMatchObject({
      confirmedPlanQty: 230, producedQty: 230, openWorkOrderQty: 0, remainingQty: -30, planStatusCode: 'PLANNED', worklistState: 'RELEASED', autoPlan: { status: 'DONE' },
    });
    expect((await plan(target, 1)).status).toBe(400);
  });

  it('소멸은 주문에서 안 만든 양까지만 센다 — 다른 W/O 가 더 만들었거나 더 만들 예정이라 채운 만큼은 소멸이 아니다', async () => {
    /** 주문 200 을 100 씩 둘로 계획하고 앞의 것을 80 만들어 소멸(20)로 마감한다 — 뒤 W/O 를 낸다. */
    const writtenOff = async () => {
      const target = await order(200);
      const short = await confirmed(target, 100);
      const { works: [other] } = await confirmed(target, 100);
      await produced(short.works[0], 80, 'WRITE_OFF');
      return { target, other };
    };
    /** 상세(묶음 SQL) · 계획 제안(순수 함수) · 등록 검사(오더별 SQL) — 세 길이 같은 수량을 내야 한다. */
    const seen = async (target: Order) => {
      const { confirmedPlanQty, producedQty, openWorkOrderQty, writtenOffQty, remainingQty } = await detail(target);
      const proposed = await proposal(target);
      return {
        detail: { confirmedPlanQty, producedQty, openWorkOrderQty, writtenOffQty, remainingQty },
        proposal: [proposed.confirmedPlanQty, proposed.remainingQty],
        refusal: (await plan(target, 1)).body.errors[0].message.match(/확정 계획 \S+ · 작성 \S+ · 잔량 [^.]+/)?.[0],
      };
    };

    const { target, other } = await writtenOff();
    expect(await seen(target)).toEqual({
      detail: { confirmedPlanQty: 200, producedQty: 80, openWorkOrderQty: 100, writtenOffQty: 20, remainingQty: 0 },
      proposal: [200, 0], refusal: '확정 계획 200 · 작성 0 · 잔량 0',
    });
    const resultId = await started(other, 110);
    expect(await seen(target)).toEqual({
      detail: { confirmedPlanQty: 200, producedQty: 190, openWorkOrderQty: 0, writtenOffQty: 10, remainingQty: 0 },
      proposal: [200, 0], refusal: '확정 계획 200 · 작성 0 · 잔량 0',
    });
    // 주문을 넘겨 만들면 소멸은 0 이다 — 초과는 실제로 넘긴 30 이고 소멸 20 을 더한 50 이 아니다.
    await correct(resultId, 150).expect(201);
    expect(await seen(target)).toEqual({
      detail: { confirmedPlanQty: 230, producedQty: 230, openWorkOrderQty: 0, writtenOffQty: 0, remainingQty: -30 },
      proposal: [230, -30], refusal: '확정 계획 230 · 작성 0 · 잔량 -30',
    });

    // 아직 안 만들었어도 만들 예정이 남은 자리를 넘기면 소멸은 0 이다 — 지시수량을 130 으로 늘린 W/O.
    const planned = await writtenOff();
    await fx.http().put(`/api/production/work-orders/${planned.other}`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
      .set('If-Match', String(await fx.version(planned.other))).send({ orderQty: 130 }).expect(200);
    expect(await seen(planned.target)).toEqual({
      detail: { confirmedPlanQty: 210, producedQty: 80, openWorkOrderQty: 130, writtenOffQty: 0, remainingQty: -10 },
      proposal: [210, -10], refusal: '확정 계획 210 · 작성 0 · 잔량 -10',
    });
  });

  it('진행 중 W/O 가 지시보다 더 만들면 마감 전에도 남은 수량이 줄어든다', async () => {
    const target = await order(200);
    const first = await confirmed(target, 100);
    const second = await confirmed(target, 100);
    await started(first.works[0], 30);
    expect(await quantities(target)).toMatchObject({ confirmedPlanQty: 200, producedQty: 30, openWorkOrderQty: 170, remainingQty: 0 });
    await started(second.works[0], 120);
    expect(await quantities(target)).toMatchObject({ confirmedPlanQty: 220, producedQty: 150, openWorkOrderQty: 70, remainingQty: -20 });
  });

  it('W/O 지시수량을 계획과 다르게 고쳤으면 W/O 지시수량으로 센다', async () => {
    const target = await order(100);
    const { works: [workOrderId] } = await confirmed(target, 100);
    await fx.http().put(`/api/production/work-orders/${workOrderId}`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
      .set('If-Match', String(await fx.version(workOrderId))).send({ orderQty: 150 }).expect(200);
    expect(await quantities(target)).toMatchObject({ confirmedPlanQty: 150, openWorkOrderQty: 150, remainingQty: -50 });
    await produced(workOrderId, 20, 'CARRY_OVER');
    expect(await quantities(target)).toMatchObject({ confirmedPlanQty: 20, producedQty: 20, openWorkOrderQty: 0, remainingQty: 80 });
  });

  it('정정한 실적은 정정본만 센다', async () => {
    const target = await order(100);
    await produced((await confirmed(target, 100)).works[0], 80, 'CARRY_OVER', UNDER, 70);
    expect(await quantities(target)).toMatchObject({ confirmedPlanQty: 80, producedQty: 80, remainingQty: 20 });
  });

  it('재작업 W/O · 앞 공정 W/O 의 양품은 세지 않는다', async () => {
    const target = await order(100, 'OTH');
    const { works: [front, last] } = await confirmed(target, 100);
    await produced(front, 70, 'CARRY_OVER');
    expect(await quantities(target)).toMatchObject({ confirmedPlanQty: 100, producedQty: 0, openWorkOrderQty: 100, remainingQty: 0 });
    await produced(last, 60, 'CARRY_OVER');
    const open = { confirmedPlanQty: 60, producedQty: 60, openWorkOrderQty: 0, writtenOffQty: 0, remainingQty: 40 };
    expect(await quantities(target)).toMatchObject(open);

    await sibling(last, 'REWORK', 'IN_PROGRESS', 500);
    await sibling(last, 'REWORK', 'CLOSED', 500);
    expect(await quantities(target)).toMatchObject(open);
    // 같은 자리의 재작업이 아닌 W/O 는 센다 — 위에서 안 센 까닭이 유형이다.
    await sibling(last, 'NORMAL', 'IN_PROGRESS', 500);
    expect(await quantities(target)).toMatchObject({ producedQty: 120, openWorkOrderQty: 440 });
  });

  it('마지막 공정 W/O 만 취소된 확정 계획은 계획 수량으로 센다', async () => {
    const target = await order(100, 'OTH');
    const { works: [, last] } = await confirmed(target, 100);
    await post(`/production/work-orders/${last}:cancel`, { reasonCode: 'PLAN_CHANGE' }, await fx.version(last)).expect(200);
    expect(await quantities(target)).toMatchObject({ confirmedPlanQty: 100, producedQty: 0, openWorkOrderQty: 100, remainingQty: 0 });
  });

  it('목록 · 상세 · 계획 제안 · 자동 계획 상태 · 등록 검사(PLAN_QTY_EXCEEDS_ORDER)가 같은 수량을 낸다', async () => {
    const target = await order(100);
    const { planId, works } = await confirmed(target, 100);
    await produced(works[0], 80, 'CARRY_OVER');

    const rows = async (query: Record<string, unknown>) => (await get('/planning/production-orders', { q: target.no, ...query })).items as Record<string, unknown>[];
    expect(await rows({})).toEqual([expect.objectContaining({
      confirmedPlanQty: 80, producedQty: 80, openWorkOrderQty: 0, writtenOffQty: 0, remainingQty: 20, planStatusCode: 'PARTIAL',
      worklistState: 'ACTION_REQUIRED', worklistReasons: [{ code: 'PLAN_QTY_REMAINING', workOrderCount: 0 }],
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
    expect((await plan(target, 21)).status).toBe(400);
    await confirmed(target, 20);
    expect(await proposal(target)).toMatchObject({ kind: 'KEEP_CONFIRMED', remainingQty: 0, plans: [] });
  });

  it('제안을 본 뒤 지시수량 안에서 실적이 올라온 것은 제안을 바꾸지 않는다 — 덜 만들고 마감하면 확정이 409 PROPOSAL_CHANGED(plans) 다', async () => {
    const target = await order(100);
    const { works } = await confirmed(target, 60);
    const seen = await proposal(target);
    const resultId = await started(works[0], 30);
    expect((await proposal(target)).basis).toEqual(seen.basis);
    await correct(resultId, 50).expect(201);
    expect((await fx.close(works[0], { ...UNDER, remainderDispositionCode: 'CARRY_OVER' })).status).toBe(200);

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

  describe('조치 필요 — 남은 수량 계획 필요(품목 LOT 크기 30)', () => {
    const lotSize = (size: number | null) => prisma.item.update({ where: { item_id: fx.wip.ids.itemX }, data: { default_production_lot_size: size } });
    beforeAll(() => lotSize(30));
    afterAll(() => lotSize(null));

    /** 목록 행의 판정 · 까닭과, 그 ERP W/O 를 칩(조치 필요 · 배포 완료)으로 걸렀을 때의 건수 — 칩 건수와 행의 상태가 같아야 한다. */
    const worklist = async (target: Order) => {
      type Row = { productionOrderNo: string; worklistState: string; worklistReasons?: { code: string }[] };
      const rows = async (query: object = {}) => ((await get('/planning/production-orders', { q: target.no, ...query })).items as Row[]).filter((row) => row.productionOrderNo === target.no);
      const [row] = await rows();
      const chips = await Promise.all(['ACTION_REQUIRED', 'RELEASED'].map(async (worklistState) => (await rows({ worklistState })).length));
      return { state: row.worklistState, reasons: row.worklistReasons?.map((reason) => reason.code), chips };
    };
    const QUIET = { state: 'RELEASED', reasons: undefined, chips: [0, 1] };
    const ALERT = { state: 'ACTION_REQUIRED', reasons: ['PLAN_QTY_REMAINING'], chips: [1, 0] };
    /** 주문 200 을 100 씩 둘로 지시해 하나는 `good` 만 만들고 이월로 마감한다 — 다른 하나(`open`)는 배포만 한다. */
    async function halfDone(good: number) {
      const target = await order(200);
      const first = await confirmed(target, 100);
      const second = await confirmed(target, 100);
      await released(second.works[0]);
      await produced(first.works[0], good, 'CARRY_OVER');
      return { target, open: second.works[0] };
    }

    it('주문만큼 계획했고 안 끝난 W/O 가 있으면 LOT 하나보다 적게 모자랄 때 조치 필요가 아니다', async () => {
      const { target } = await halfDone(71);
      expect(await quantities(target)).toMatchObject({ remainingQty: 29, planStatusCode: 'PARTIAL' });
      expect(await worklist(target)).toEqual(QUIET);
    });

    it('LOT 하나 이상 모자라면 안 끝난 W/O 가 있어도 조치 필요다 — LOT 크기가 없는 품목은 W/O 가 끝날 때까지 알리지 않는다', async () => {
      const { target } = await halfDone(70);
      expect(await worklist(target)).toEqual(ALERT);
      await lotSize(null);
      try {
        expect(await worklist(target)).toEqual(QUIET);
      } finally {
        await lotSize(30);
      }
    });

    it('마지막 W/O 가 끝나면 조금 모자라도 조치 필요다', async () => {
      const { target, open } = await halfDone(95);
      expect(await worklist(target)).toEqual(QUIET);
      await reported(open, 99);
      expect((await fx.close(open, { ...UNDER, remainderDispositionCode: 'CARRY_OVER' })).status).toBe(200);
      expect(await quantities(target)).toMatchObject({ remainingQty: 6 });
      expect(await worklist(target)).toEqual(ALERT);
    });

    it('처음부터 주문보다 적게 계획했으면 지금처럼 조치 필요다 — W/O 지시수량을 줄여도 같다', async () => {
      const less = await order(200);
      await released((await confirmed(less, 190)).works[0]);
      expect(await worklist(less)).toEqual(ALERT);

      const reduced = await order(100);
      const { works: [workOrderId] } = await confirmed(reduced, 100);
      await fx.http().put(`/api/production/work-orders/${workOrderId}`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
        .set('If-Match', String(await fx.version(workOrderId))).send({ orderQty: 90 }).expect(200);
      await released(workOrderId);
      expect(await worklist(reduced)).toEqual(ALERT);
    });
  });
});
