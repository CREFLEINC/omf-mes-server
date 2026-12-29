/**
 * W/O 마감 허용 범위 %(사용자 결정 2026-12-24) — 공장 정책 `WORK_ORDER_CLOSE_TOLERANCE_PCT`. 양품이 지시수량 ± % 안이면 정상 마감이다.
 * 조회 · 마감 · 실적 저장 전 확인 · W/O 목록 판정 거르기 · ERP W/O 의 조치 필요 판정이 같은 값을 쓴다.
 * 품목 X(1공정). 계획·확정·배포·실적·마감은 API 로 탄다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture } from './support/final-close-fixture';
import { preIssueLots } from './support/pre-issued-lots';

const PREFIX = 'CTL24';
const AT = '2026-12-01T01:00:00.000Z';
const POLICY = 'WORK_ORDER_CLOSE_TOLERANCE_PCT';
const UNDER = { reasonCode: 'EQUIPMENT_FAILURE', remainderDispositionCode: 'CARRY_OVER' };

describe('W/O 마감 허용 범위 % (e2e)', () => {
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
    await prisma.bom.updateMany({ where: { bom_code: `${PREFIX}-BOM-X` }, data: { is_default: true } });
    await prisma.routing.updateMany({ where: { routing_code: `${PREFIX}-RT-X` }, data: { is_default: true } });
  }, 120_000);

  afterAll(async () => {
    await prisma.operation_policy.deleteMany({ where: { policy_code: POLICY } });
    await app.close();
  });

  const post = (path: string, body: object = {}, version?: number) => {
    const call = fx.http().post(`/api${path}`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.wip.workerNo);
    return (version === undefined ? call : call.set('If-Match', String(version))).send(body);
  };
  const get = async (path: string, query: Record<string, unknown> = {}) => (await fx.http().get(`/api${path}`).set('Cookie', fx.cookie).query(query).expect(200)).body;
  const tolerance = (plantId: bigint, pct: number, from = '2001-01-01', to?: string) => prisma.operation_policy.create({ data: {
    policy_code: POLICY, plant_id: plantId, value_numeric: pct, effective_from: new Date(`${from}T00:00:00.000Z`),
    effective_to: to === undefined ? null : new Date(`${to}T00:00:00.000Z`),
  } });

  /** 주문 `orderQty` 를 `quantities` 로 나눠 지시하고 배포한다 — ERP W/O 와 W/O 들을 낸다. */
  async function ordered(orderQty: number, quantities: number[]) {
    const source = await prisma.production_plan.findFirstOrThrow({ where: { plan_no: `${PREFIX}-PP-X` } });
    const order = await prisma.production_order.create({ data: {
      production_order_no: `${PREFIX}-${fx.run}-PO${fx.wip.next()}`, business_unit_id: fx.wip.ids.unit, plant_id: fx.wip.ids.plant,
      item_id: fx.wip.ids.itemX, order_qty: orderQty, uom_id: fx.uom, status_code: 'RECEIVED',
    } });
    const works: bigint[] = [];
    const place = fx.wip.ids.location;
    for (const plannedQty of quantities) {
      const draft = (await post('/planning/production-plans', {
        productionOrderId: Number(order.production_order_id), planDate: '2027-01-11', plannedQty, uomId: Number(fx.uom), bomId: Number(source.bom_id), routingId: Number(source.routing_id),
      }).expect(201)).body;
      await post(`/planning/production-plans/${draft.productionPlanId}:confirm`, {}, draft.versionNo).expect(200);
      const { work_order_id: workOrderId } = await prisma.work_order.findFirstOrThrow({ where: { production_plan_id: BigInt(draft.productionPlanId) } });
      await prisma.work_order.update({ where: { work_order_id: workOrderId }, data: {
        production_line_id: fx.wip.ids.line, default_wip_location_id: place, default_fg_location_id: place, default_scrap_location_id: place,
      } });
      await post(`/production/work-orders/${workOrderId}:release`, { lotSize: 1000 }, await fx.version(workOrderId)).expect(200);
      await preIssueLots(app, workOrderId);
      // 만들 때부터 LOT 크기만큼 담는 LOT 이다 — 지시보다 더 만든 양도 한 LOT 에 담는다.
      await prisma.lot.updateMany({ where: { source_type_code: 'WORK_ORDER', source_id: workOrderId }, data: { initial_qty: 1000 } });
      await fx.wip.backdateRelease(workOrderId);
      works.push(workOrderId);
    }
    return { id: order.production_order_id, no: order.production_order_no, works };
  }
  /** 지시 100 인 W/O 에 양품 `good` 을 올린다 — 마감하지 않는다. */
  async function made(good: number): Promise<bigint> {
    const { works: [workOrderId] } = await ordered(100, [100]);
    await reported(workOrderId, good);
    return workOrderId;
  }
  async function reported(workOrderId: bigint, good: number): Promise<void> {
    const [slot] = await fx.wip.slots(workOrderId);
    await fx.wip.result(workOrderId, slot.lot_id, good, AT).expect(201);
  }
  const judgment = async (workOrderId: bigint) => (await get(`/production/work-orders/${workOrderId}`)).progress.completionJudgmentCode as string;
  /** 판정으로 거른 W/O 목록에 이 W/O 가 드는가 — [미달, 정상, 초과]. 든 줄의 판정이 거른 값과 같아야 한다. */
  const listedAs = async (workOrderId: bigint) => {
    const { production_plan_id: planId } = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } });
    return Promise.all(['UNDER', 'NORMAL', 'OVER'].map(async (completionJudgmentCode) => {
      const { items } = await get('/production/work-orders', { productionPlanId: Number(planId), statusCode: 'RELEASED,IN_PROGRESS', completionJudgmentCode });
      for (const item of items) expect(item.progress.completionJudgmentCode).toBe(completionJudgmentCode);
      return items.length as number;
    }));
  };
  const closeCode = async (workOrderId: bigint, body: object) => {
    const response = await fx.close(workOrderId, body as Record<string, unknown>);
    return response.status === 200 ? 200 : response.body.errors[0].code as string;
  };

  it('정책이 없으면 1개 차이도 미달 · 초과다 — 기간이 지났거나 아직 시작하지 않은 정책은 없는 것과 같다', async () => {
    await tolerance(fx.wip.ids.plant, 30, '2000-01-01', '2000-12-31');
    await tolerance(fx.wip.ids.plant, 30, '2999-01-01');
    const [short, over] = [await made(99), await made(101)];
    expect([await judgment(short), await judgment(over)]).toEqual(['UNDER', 'OVER']);
    expect([await listedAs(short), await listedAs(over)]).toEqual([[1, 0, 0], [0, 0, 1]]);
    expect(await closeCode(short, {})).toBe('REMAINDER_DISPOSITION_REQUIRED');
  });

  describe('허용 5%', () => {
    beforeAll(async () => {
      // 다른 공장의 정책은 이 공장 판정에 들지 않는다 — 더 늦게 만든 30% 가 이기면 94 도 정상이 된다.
      const base = await prisma.plant.findUniqueOrThrow({ where: { plant_id: fx.wip.ids.plant } });
      const other = await prisma.plant.upsert({
        where: { legal_entity_id_plant_code: { legal_entity_id: base.legal_entity_id, plant_code: `${PREFIX}-PL2` } }, update: {},
        create: { legal_entity_id: base.legal_entity_id, business_unit_id: base.business_unit_id, plant_code: `${PREFIX}-PL2`, plant_name: `${PREFIX} 다른 공장`, timezone_code: base.timezone_code },
      });
      await tolerance(fx.wip.ids.plant, 5);
      await tolerance(other.plant_id, 30);
    });

    it('지시 100 — 양품 95 는 정상(처분을 보내면 400), 94 는 미달, 105 는 정상, 106 은 초과', async () => {
      const works = await Promise.all([94, 95, 105, 106].map((good) => made(good)));
      expect(await Promise.all(works.map(judgment))).toEqual(['UNDER', 'NORMAL', 'NORMAL', 'OVER']);

      const [under, lower, upper, over] = works;
      expect(await closeCode(lower, UNDER)).toBe('REMAINDER_DISPOSITION_NOT_ALLOWED');
      expect([await closeCode(lower, {}), await closeCode(upper, {})]).toEqual([200, 200]);
      expect([await closeCode(under, {}), await closeCode(over, {})]).toEqual(['REMAINDER_DISPOSITION_REQUIRED', 'REQUIRED']);
      const closed = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: lower } });
      expect([closed.status_code, closed.close_judgment_code, closed.close_disposition_code]).toEqual(['CLOSED', 'NORMAL', null]);
    });

    it('공장마다 % 가 달라도 W/O 목록 판정 거르기와 상세 판정이 같다 — 실적 저장 전 확인도 같다', async () => {
      const [under, normal, upper, over] = [await made(94), await made(95), await made(105), await made(106)];
      expect([await judgment(under), await listedAs(under)]).toEqual(['UNDER', [1, 0, 0]]);
      expect([await judgment(normal), await listedAs(normal)]).toEqual(['NORMAL', [0, 1, 0]]);
      expect([await listedAs(upper), await listedAs(over)]).toEqual([[0, 1, 0], [0, 0, 1]]);
      // 94 에 1 을 더 올리면 정상이 된다고 미리 알린다.
      expect((await get(`/production/work-orders/${under}/result-check`, { goodQty: 1 })).completionJudgmentCode).toBe('NORMAL');
    });

    it('마지막 W/O 가 끝난 뒤 모자란 양이 주문의 허용 % 안이면 조치 필요가 아니다', async () => {
      const state = async (target: { id: bigint }) => {
        const { worklistState, remainingQty } = await get(`/planning/production-orders/${target.id}`);
        return [worklistState, remainingQty];
      };
      // 다 끝난 뒤에는 LOT 크기가 아니라 허용 % 로 가른다 — 모자란 10 은 LOT(5) 둘이지만 주문 200 의 5% 안이다.
      await prisma.item.update({ where: { item_id: fx.wip.ids.itemX }, data: { default_production_lot_size: 5 } });
      const within = await ordered(200, [100, 100]);
      for (const workOrderId of within.works) {
        await reported(workOrderId, 95);
        expect(await closeCode(workOrderId, {})).toBe(200);
      }
      expect(await state(within)).toEqual(['RELEASED', 10]);

      const beyond = await ordered(200, [100, 100]);
      await reported(beyond.works[0], 95);
      await reported(beyond.works[1], 94);
      expect([await closeCode(beyond.works[0], {}), await closeCode(beyond.works[1], UNDER)]).toEqual([200, 200]);
      expect(await state(beyond)).toEqual(['ACTION_REQUIRED', 11]);
      expect((await get('/planning/production-orders', { q: beyond.no, worklistState: 'ACTION_REQUIRED' })).items).toHaveLength(1);
      expect((await get('/planning/production-orders', { q: within.no, worklistState: 'ACTION_REQUIRED' })).items).toHaveLength(0);
    });
  });
});
