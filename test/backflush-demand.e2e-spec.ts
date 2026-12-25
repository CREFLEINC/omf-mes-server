/**
 * 추적 시스템 W/O 의 자재 수요(사용자 결정 2026-12-21). 추적 W/O 는 생산창고 출고 요청을 만들지 않고 실적 때 차감 창고에서 바로 빠진다 —
 * 남은 BOM 소요(지시 수량 − 양품 합)를 수요로 내어 W/O별 자재 준비와 자동 보충에 잡히게 한다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { weeklyWorkingDays } from '../src/app/policy/working-days';
import { workDateAfter } from '../src/core/calendar/issue-work-date';
import { BackflushDemand, backflushDemands } from '../src/core/material-issue/backflush-demand';
import { ReplenishmentRunService } from '../src/logistics/replenishment/replenishment-run.service';
import { localDate } from '../src/planning/production-plan/plan-window';
import { PrismaService } from '../src/prisma/prisma.service';
import { Place, ReplenishmentFixture } from './support/replenishment-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const PREFIX = `BFD${randomUUID().slice(0, 6)}`;
const HANOI = 'Asia/Ho_Chi_Minh';

interface Site { key: string; plantId: bigint; prod: Place; lineId: bigint; planId: bigint }

describe('추적 W/O 자재 수요 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: ReplenishmentFixture;
  let trackingBom: bigint;
  let workerId: bigint;
  let soon: string;
  let resultSeq = 0;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new ReplenishmentFixture(app, prisma, PREFIX);
    await fx.setup();
    // 추적 BOM — 제품 1 에 X 2 · Y 1.
    trackingBom = (await prisma.bom.create({
      data: {
        parent_item_id: fx.ids.fg, bom_code: `${PREFIX}-BOM-TR`, bom_version: 1, status_code: 'CONFIRMED',
        effective_from: new Date('2026-01-01T00:00:00.000Z'), base_qty: 1, base_uom_id: fx.ids.uom,
      },
    })).bom_id;
    await prisma.bom_component.createMany({
      data: [
        { bom_id: trackingBom, component_item_id: fx.items.X, required_qty: 2, uom_id: fx.ids.uom, sequence_no: 1 },
        { bom_id: trackingBom, component_item_id: fx.items.Y, required_qty: 1, uom_id: fx.ids.uom, sequence_no: 2 },
      ],
    });
    const first = await site('A');
    workerId = (await prisma.worker.create({
      data: { worker_no: `${PREFIX}-W`, worker_name: '추적', plant_id: first.plantId, business_unit_id: fx.ids.unit, status_code: 'EMPLOYED' },
    })).worker_id;
    const today = localDate(new Date(), HANOI);
    soon = workDateAfter(today, await weeklyWorkingDays(prisma, first.plantId, today), 2);
  }, 120_000);

  afterAll(async () => {
    await prisma.production_result.deleteMany({ where: { work_order: { work_order_no: { startsWith: PREFIX } } } });
    await prisma.worker.deleteMany({ where: { worker_no: { startsWith: PREFIX } } });
    await fx.cleanup();
    await app.close();
  });

  const sites: Record<string, Site> = {};

  /** 공장 하나 — 생산창고 · 라인 · 추적 계획(자동). `policy` 면 그 생산창고가 차감 창고다. */
  async function site(key: string, policy = true): Promise<Site> {
    const plantId = await fx.plant(key, HANOI);
    const prod = await fx.warehouse(plantId, `${key}-PROD`);
    const lineId = await fx.line(key, `${key}-L`, await fx.department(`${key}-D`, [prod.warehouseId]));
    if (policy) {
      await prisma.operation_policy.create({
        data: { policy_code: 'BACKFLUSH_WAREHOUSE', plant_id: plantId, value_text: `${PREFIX}-${key}-PROD`, effective_from: new Date('2026-01-01') },
      });
    }
    const planId = await fx.plan(plantId, `${key}-TR`, fx.ids.unit);
    await prisma.production_plan.update({ where: { production_plan_id: planId }, data: { created_automatically: true, bom_id: trackingBom } });
    sites[key] = { key, plantId, prod, lineId, planId };
    return sites[key];
  }

  async function trackingWorkOrder(s: Site, productionDate: string, orderQty: number, status = 'RELEASED', planId = s.planId): Promise<bigint> {
    const id = await fx.workOrder({ plantKey: s.key, lineId: s.lineId, operation: 'XYZ', productionDate, planId });
    await prisma.work_order.update({ where: { work_order_id: id }, data: { order_qty: orderQty, status_code: status } });
    return id;
  }

  async function result(workOrderId: bigint, goodQty: number): Promise<void> {
    resultSeq += 1;
    await prisma.production_result.create({
      data: {
        production_result_no: `${PREFIX}-PR${resultSeq}`, work_order_id: workOrderId, result_sequence: resultSeq, uom_id: fx.ids.uom,
        good_qty: goodQty, result_source_code: 'TRACKING_SYSTEM', occurred_at: new Date(), worker_id: workerId, status_code: 'CONFIRMED',
        idempotency_key: `${PREFIX}-PR${resultSeq}`,
      },
    });
  }

  const demandsOf = async (s: Site) =>
    (await backflushDemands(prisma, { plantId: s.plantId, timezone: HANOI }))
      .map((d: BackflushDemand) => ({ workOrderId: d.workOrderId, itemId: d.itemId, qty: d.qty.toNumber(), warehouseId: d.warehouseId, productionDate: d.productionDate }));

  it('추적 W/O 의 필요량은 리프 BOM 소요 × (지시 수량 − 실적 합)이다 — 실적이 들어오면 그만큼 준다', async () => {
    const s = sites.A;
    const wo = await trackingWorkOrder(s, soon, 10);
    const at = { warehouseId: s.prod.warehouseId, productionDate: soon, workOrderId: wo };

    expect(await demandsOf(s)).toEqual([{ ...at, itemId: fx.items.X, qty: 20 }, { ...at, itemId: fx.items.Y, qty: 10 }]);
    await result(wo, 4);
    expect(await demandsOf(s)).toEqual([{ ...at, itemId: fx.items.X, qty: 12 }, { ...at, itemId: fx.items.Y, qty: 6 }]);
    await result(wo, 6);
    expect(await demandsOf(s)).toEqual([]);
  });

  it('자동 계획에서 난 재작업 W/O 는 필요량을 내지 않는다 — BOM 자재를 새로 쓰지 않는다', async () => {
    const s = await site('R');
    const rework = await trackingWorkOrder(s, soon, 10);
    expect(await demandsOf(s)).toHaveLength(2);
    await prisma.work_order.update({ where: { work_order_id: rework }, data: { work_order_type_code: 'REWORK' } });
    expect(await demandsOf(s)).toEqual([]);
  });

  it('하위 BOM 은 끝 자재까지 풀고, 여러 W/O 를 한꺼번에 풀어도 W/O 마다 남은 양대로 따로 낸다', async () => {
    const s = await site('F');
    // 제품 1 = X 1 · V 2, V 는 이 공장 기본 BOM 으로 V 1 = Z 3.
    const bom = async (code: string, parent: bigint, lines: [bigint, number][], plantDefault: boolean) => {
      const row = await prisma.bom.create({
        data: {
          parent_item_id: parent, bom_code: `${PREFIX}-BOM-${code}`, bom_version: 1, status_code: 'CONFIRMED', effective_from: new Date('2026-01-01T00:00:00.000Z'),
          base_qty: 1, base_uom_id: fx.ids.uom, ...(plantDefault ? { plant_id: s.plantId, is_default: true } : {}),
        },
      });
      await prisma.bom_component.createMany({
        data: lines.map(([item, qty], index) => ({ bom_id: row.bom_id, component_item_id: item, required_qty: qty, uom_id: fx.ids.uom, sequence_no: index + 1 })),
      });
      return row.bom_id;
    };
    const top = await bom('F', fx.ids.fg, [[fx.items.X, 1], [fx.items.V, 2]], false);
    await bom('F-V', fx.items.V, [[fx.items.Z, 3]], true);
    await prisma.production_plan.update({ where: { production_plan_id: s.planId }, data: { bom_id: top } });
    const first = await trackingWorkOrder(s, soon, 10);
    const second = await trackingWorkOrder(s, soon, 5);
    await result(second, 1);
    const at = { warehouseId: s.prod.warehouseId, productionDate: soon };

    expect(await demandsOf(s)).toEqual([
      { ...at, workOrderId: first, itemId: fx.items.X, qty: 10 },
      { ...at, workOrderId: first, itemId: fx.items.Z, qty: 60 },
      { ...at, workOrderId: second, itemId: fx.items.X, qty: 4 },
      { ...at, workOrderId: second, itemId: fx.items.Z, qty: 24 },
    ]);
  });

  it('BACKFLUSH_WAREHOUSE 정책이 없는 공장은 추적 W/O 수요가 없다', async () => {
    const s = await site('B', false);
    await trackingWorkOrder(s, soon, 10);

    expect(await demandsOf(s)).toEqual([]);
  });

  it('배포 전 · 마감된 추적 W/O 와 사람이 세운 계획의 W/O 는 수요가 없다', async () => {
    const s = await site('C');
    await trackingWorkOrder(s, soon, 10, 'PLANNED');
    await trackingWorkOrder(s, soon, 10, 'CLOSED');
    const manualPlan = await fx.plan(s.plantId, 'C-MAN', fx.ids.unit);
    await prisma.production_plan.update({ where: { production_plan_id: manualPlan }, data: { bom_id: trackingBom } });
    await trackingWorkOrder(s, soon, 10, 'RELEASED', manualPlan);

    expect(await demandsOf(s)).toEqual([]);
  });

  it('W/O별 자재 준비에 추적 W/O 가 생산일 순으로 배정된다', async () => {
    const s = await site('D');
    const later = workDateAfter(soon, await weeklyWorkingDays(prisma, s.plantId, soon), 1);
    // 늦은 W/O 를 먼저 만든다 — 배정은 만든 순서가 아니라 생산일 순이다.
    const late = await trackingWorkOrder(s, later, 10);
    const early = await trackingWorkOrder(s, soon, 10);
    await fx.stock(s.prod, 'X', 30);
    await fx.stock(s.prod, 'Y', 4);
    const noOf = async (id: bigint) => (await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: id } })).work_order_no;

    const res = await request(app.getHttpServer())
      .get('/api/logistics/material-readiness/work-orders')
      .query({ plantId: Number(s.plantId), productionDateFrom: soon, productionDateTo: later })
      .set('Cookie', fx.replenishmentCookie)
      .expect(200);
    const validate = contractValidator('logistics-01자재창고.json', 'GET /logistics/material-readiness/work-orders');
    expect(validate(res.body)).toBe(true);
    expect(validate.errors ?? []).toEqual([]);
    const items = res.body.items as { workOrderNo: string; statusCode: string; lines: Record<string, unknown>[] }[];
    const byNo = new Map(items.map((wo) => [wo.workOrderNo, wo]));
    const zero = { inTransitQty: 0, pendingIssueQty: 0, materialWarehouseQty: 0 };
    // X 재고 30: 앞 W/O 가 20, 뒤 W/O 가 10 · 부족 10. Y 재고 4: 앞 W/O 가 4 · 부족 6, 뒤 W/O 는 부족 10.
    expect(byNo.get(await noOf(early))?.lines).toEqual(expect.arrayContaining([
      expect.objectContaining({ itemCode: `${PREFIX}-X`, requiredQty: 20, stockQty: 20, shortageQty: 0, statusCode: 'READY', ...zero }),
      expect.objectContaining({ itemCode: `${PREFIX}-Y`, requiredQty: 10, stockQty: 4, shortageQty: 6, statusCode: 'SHORT', ...zero }),
    ]));
    expect(byNo.get(await noOf(late))?.lines).toEqual(expect.arrayContaining([
      expect.objectContaining({ itemCode: `${PREFIX}-X`, requiredQty: 20, stockQty: 10, shortageQty: 10, statusCode: 'SHORT', ...zero }),
      expect.objectContaining({ itemCode: `${PREFIX}-Y`, requiredQty: 10, stockQty: 0, shortageQty: 10, statusCode: 'SHORT', ...zero }),
    ]));
  });

  it('자동 보충 러너가 추적 W/O 수요를 출고 예정으로 센다', async () => {
    const s = await site('E');
    const material = await fx.warehouse(s.plantId, 'E-MAT', 'MATERIAL');
    await fx.stock(material, 'X', 100);
    await fx.stock(material, 'Y', 100);
    await fx.stock(s.prod, 'X', 5);
    await trackingWorkOrder(s, soon, 10);

    const run = await app.get(ReplenishmentRunService).runNow(Number(s.prod.warehouseId), Number(fx.ids.user));
    const lineOf = (key: 'X' | 'Y') => run.lines.find((l) => l.itemId === Number(fx.items[key]));
    // X: 예정 20 − 가용 5 = 15. Y: 예정 10.
    expect(lineOf('X')).toMatchObject({ resultCode: 'CREATED', requestedQty: 15, basisCode: 'DEMAND', demandQty: 20 });
    expect(lineOf('Y')).toMatchObject({ resultCode: 'CREATED', requestedQty: 10, basisCode: 'DEMAND', demandQty: 10 });
  });
});
