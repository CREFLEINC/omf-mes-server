/**
 * W/O 배포 뒤 자재창고 요청(사용자 결정 2026-12-21 · PL13 D3·D4·D7 — 사람이 배포한 W/O 도 2026-12-26). 자재마다 min(자재 준비의 공장 전체 부족, 이 W/O 필요량)을
 * 차감 창고(생산창고)로 요청한다. 필요 시각은 생산일 2근무일 전 0시(공장 현지)다. W/O 를 취소하면 아직 안 집은 요청을 취소하고,
 * 마감하면 집은 양은 두고 나머지를 닫는다(사용자 결정 2026-12-26).
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { weeklyWorkingDays } from '../src/app/policy/working-days';
import { issueWorkDate, workDateAfter } from '../src/core/calendar/issue-work-date';
import { pairKey } from '../src/core/material-issue/planned-stock';
import { materialStocks } from '../src/core/material-issue/replenishment-source';
import { ReleaseMaterialRequest } from '../src/logistics/material-readiness/release-material-request';
import { itemShortages } from '../src/logistics/material-readiness/item-shortage';
import { readinessLines } from '../src/logistics/material-readiness/readiness-allocation';
import { PickingQueryService } from '../src/logistics/picking/picking-query.service';
import { localDate, zonedToUtc } from '../src/planning/production-plan/plan-window';
import { PrismaService } from '../src/prisma/prisma.service';
import { NumberingService } from '../src/core/numbering';
import { WorkOrderCancelService } from '../src/production/work-order/work-order-cancel.service';
import { WorkOrderCloseService } from '../src/production/work-order/work-order-close.service';
import { untilLockWaits, whileLocked } from './support/lock-wait';
import { contractValidator } from './support/wip-lot-fixture';
import { Place, ReplenishmentFixture } from './support/replenishment-fixture';

const PREFIX = `RMR${randomUUID().slice(0, 6)}`;
const HANOI = 'Asia/Ho_Chi_Minh';

interface Site { key: string; plantId: bigint; prod: Place; mat: Place; lineId: bigint; planId: bigint }

describe('W/O 배포 뒤 자재창고 요청 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: ReplenishmentFixture;
  let materials: ReleaseMaterialRequest;
  let trackingBom: bigint;
  let days: 5 | 6;
  let d1: string;
  let d2: string;
  const sites: Record<string, Site> = {};

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    materials = app.get(ReleaseMaterialRequest);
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
    const today = localDate(new Date(), HANOI);
    days = await weeklyWorkingDays(prisma, first.plantId, today);
    d1 = workDateAfter(today, days, 5);
    d2 = workDateAfter(today, days, 6);
  }, 120_000);

  afterAll(async () => {
    await fx.cleanup();
    await app.close();
  });

  /** 공장 하나 — 차감 창고(생산창고) · 자재창고 · 라인 · 추적 계획. `policy` 가 거짓이면 차감 창고 정책이 없는 공장(PL11)이다. */
  async function site(key: string, policy = true): Promise<Site> {
    const plantId = await fx.plant(key, HANOI);
    const prod = await fx.warehouse(plantId, `${key}-PROD`);
    const mat = await fx.warehouse(plantId, `${key}-MAT`, 'MATERIAL');
    const lineId = await fx.line(key, `${key}-L`, await fx.department(`${key}-D`, [prod.warehouseId]));
    if (policy) {
      await prisma.operation_policy.create({
        data: { policy_code: 'BACKFLUSH_WAREHOUSE', plant_id: plantId, value_text: `${PREFIX}-${key}-PROD`, effective_from: new Date('2026-01-01') },
      });
    }
    const planId = await fx.plan(plantId, `${key}-TR`, fx.ids.unit);
    await prisma.production_plan.update({ where: { production_plan_id: planId }, data: { created_automatically: true, bom_id: trackingBom } });
    sites[key] = { key, plantId, prod, mat, lineId, planId };
    return sites[key];
  }

  /** 배포된 추적 W/O — 배포 자체는 다른 시험이 본다. 여기서는 배포 뒤 요청만 본다. */
  async function trackingWorkOrder(s: Site, productionDate: string, orderQty: number, planId = s.planId): Promise<bigint> {
    const id = await fx.workOrder({ plantKey: s.key, lineId: s.lineId, operation: 'XYZ', productionDate, planId });
    await prisma.work_order.update({ where: { work_order_id: id }, data: { order_qty: orderQty, status_code: 'RELEASED' } });
    return id;
  }

  const demandRequests = (workOrderId: bigint) => prisma.material_issue_request.findMany({
    where: { demand_work_order_id: workOrderId },
    include: { material_issue_request_line: { orderBy: { line_no: 'asc' } } },
    orderBy: { material_issue_request_id: 'asc' },
  });
  const linesOf = (request: { material_issue_request_line: { item_id: bigint; requested_qty: { toNumber(): number }; shortage_qty: { toNumber(): number } }[] }) =>
    request.material_issue_request_line.map((line) => [line.item_id, line.requested_qty.toNumber(), line.shortage_qty.toNumber()]);
  const workOrderNo = async (id: bigint) => (await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: id } })).work_order_no;

  it('추적 W/O 를 배포하면 생산창고 재고로 못 덮는 양만 자재창고에 요청한다 — 필요 시각은 생산일 2근무일 전 0시(공장 현지)', async () => {
    const s = sites.A;
    await fx.stock(s.prod, 'X', 5);
    await fx.stock(s.mat, 'X', 100);
    await fx.stock(s.mat, 'Y', 100);
    const wo = await trackingWorkOrder(s, d1, 10);

    const nos = await materials.requestFor(wo);

    const [made, ...rest] = await demandRequests(wo);
    expect(rest).toEqual([]);
    expect(nos).toEqual([made.issue_request_no]);
    expect(made).toMatchObject({
      request_type_code: 'REPLENISHMENT', replenishment_origin_code: 'AUTO', work_order_id: null, source_warehouse_id: s.mat.warehouseId,
      remarks: `W/O 배포 — ${await workOrderNo(wo)}`, required_at: zonedToUtc(issueWorkDate(d1, days, 2), '00:00:00', HANOI),
    });
    // X 20 − 생산창고 5 = 15 · Y 10.
    expect(linesOf(made)).toEqual([[fx.items.X, 15, 0], [fx.items.Y, 10, 0]]);
    const arrival = await prisma.location.findUniqueOrThrow({ where: { location_id: made.destination_location_id as bigint } });
    expect(arrival.warehouse_id).toBe(s.prod.warehouseId);
    expect(await fx.pickings(made.material_issue_request_id)).toHaveLength(1);
  });

  it('대차 적재 수량이 있는 자재는 대차 배수로 요청하고, 품목 값을 바꿔도 만든 요청의 대차 수량은 그대로다', async () => {
    const s = await site('CART');
    await fx.stock(s.mat, 'X', 1000);
    await fx.stock(s.mat, 'Y', 1000);
    await prisma.item.update({ where: { item_id: fx.items.Y }, data: { cart_load_qty: 24 } });
    try {
      const wo = await trackingWorkOrder(s, d1, 321);
      await materials.requestFor(wo);
      await prisma.item.update({ where: { item_id: fx.items.Y }, data: { cart_load_qty: 30 } });

      const [made] = await demandRequests(wo);
      const detail = await request(app.getHttpServer())
        .get(`/api/logistics/material-issue-requests/${made.material_issue_request_id}`).set('Cookie', fx.replenishmentCookie).expect(200);
      expect(detail.body.lines).toMatchObject([
        { itemId: Number(fx.items.X), requestedQty: 642, requiredQty: null, packageQty: null, cartLoadQty: null },
        { itemId: Number(fx.items.Y), requestedQty: 336, requiredQty: 321, packageQty: null, cartLoadQty: 24 },
      ]);
      const [order] = await fx.pickings(made.material_issue_request_id);
      expect((await app.get(PickingQueryService).get(Number(order.picking_order_id))).items).toMatchObject([
        { itemId: Number(fx.items.X), cartLoadQty: null }, { itemId: Number(fx.items.Y), requestedQty: 336, cartLoadQty: 24 },
      ]);
    } finally {
      await prisma.item.update({ where: { item_id: fx.items.Y }, data: { cart_load_qty: null } });
    }
  });

  it('W/O 배포가 만든 보충 피킹은 그 W/O 의 라인을 싣는다 — 요청을 일으킨 W/O 가 없으면 null 이다 (PL13 PDA · 사용자 결정 2026-12-21)', async () => {
    const s = await site('P');
    await fx.stock(s.mat, 'X', 100);
    await fx.stock(s.mat, 'Y', 100);
    const wo = await trackingWorkOrder(s, d1, 10);
    await materials.requestFor(wo);
    const [made] = await demandRequests(wo);
    const [picking] = await fx.pickings(made.material_issue_request_id);
    const lineOf = async () => (await app.get(PickingQueryService).get(Number(picking.picking_order_id))).pickingOrder;

    expect(await lineOf()).toMatchObject({ workOrderNo: null, productionLine: { productionLineId: Number(s.lineId) } });

    await prisma.material_issue_request.update({ where: { material_issue_request_id: made.material_issue_request_id }, data: { demand_work_order_id: null } });
    expect((await lineOf()).productionLine).toBeNull();
  });

  it('이미 오는 중이거나 낸 요청은 다시 요청하지 않는다 — 다 덮이면 요청을 만들지 않는다', async () => {
    const s = sites.A;
    const travelling = await fx.stock(s.prod, 'X', 10);
    await prisma.inventory_balance.updateMany({ where: { lot_id: travelling }, data: { inventory_status_code: 'IN_TRANSIT' } });
    const [earlier] = await prisma.work_order.findMany({ where: { production_plan_id: s.planId }, select: { work_order_id: true } });
    // 앞 W/O 를 다시 불러도 그대로 — 낸 요청이 덮는다.
    expect(await materials.requestFor(earlier.work_order_id)).toEqual([]);

    const wo = await trackingWorkOrder(s, d1, 5);
    await materials.requestFor(wo);

    // X 10 은 이동 중 10 이 덮는다(앞 W/O 는 재고 5 + 이동 중 10 + 요청 5). Y 5 만 요청한다.
    const made = await demandRequests(wo);
    expect(made.map(linesOf)).toEqual([[[fx.items.Y, 5, 0]]]);
  });

  it('생산일이 빠른 W/O 를 나중에 배포해도 모자란 만큼 요청한다 — 먼저 낸 요청을 빠른 W/O 가 가져가도 합계가 맞는다', async () => {
    const s = await site('C');
    await fx.stock(s.prod, 'X', 5);
    await fx.stock(s.mat, 'X', 100);
    await fx.stock(s.mat, 'Y', 100);
    const late = await trackingWorkOrder(s, d2, 10);
    await materials.requestFor(late);
    const early = await trackingWorkOrder(s, d1, 10);

    await materials.requestFor(early);

    expect((await demandRequests(late)).map(linesOf)).toEqual([[[fx.items.X, 15, 0], [fx.items.Y, 10, 0]]]);
    // 빠른 W/O 가 재고 5 와 늦은 W/O 의 요청 15 를 먼저 가져간다 — 늦은 W/O 몫 X 20 · Y 10 을 새로 요청한다.
    const [made] = await demandRequests(early);
    expect(linesOf(made)).toEqual([[fx.items.X, 20, 0], [fx.items.Y, 10, 0]]);
    expect(made.required_at).toEqual(zonedToUtc(issueWorkDate(d1, days, 2), '00:00:00', HANOI));
    const readiness = await readinessLines(prisma, { plantId: s.plantId, timezone: HANOI, days });
    expect(readiness.filter((line) => line.shortageQty.gt(0))).toEqual([]);
  });

  it('자재창고 재고가 모자라도 모자란 양을 모두 요청한다 — 기본 자재 창고가 없고 어느 자재창고에도 없는 자재는 요청하지 않는다', async () => {
    const s = await site('D');
    await fx.stock(s.mat, 'X', 8);
    const wo = await trackingWorkOrder(s, d1, 10);

    await materials.requestFor(wo);

    expect((await demandRequests(wo)).map(linesOf)).toEqual([[[fx.items.X, 20, 0]]]);
  });

  it('요청했지만 자재창고에 재고가 없는 양은 오는 중이 아니라 부족으로 남고, 다시 요청하지 않는다', async () => {
    const s = await site('N');
    await fx.stock(s.mat, 'X', 8);
    const wo = await trackingWorkOrder(s, d1, 10);
    await materials.requestFor(wo);

    const x = (await readinessLines(prisma, { plantId: s.plantId, timezone: HANOI, days })).find((line) => line.itemId === fx.items.X);
    expect([x?.pendingIssueQty, x?.shortageQty, x?.requestedNoStockQty].map(Number)).toEqual([8, 12, 12]);
    expect((await itemShortages(prisma, s.plantId, [fx.items.X])).get(fx.items.X)?.shortageQty.toNumber()).toBe(12);
    expect(await materials.requestFor(wo)).toEqual([]);

    const range = { plantId: Number(s.plantId), productionDateFrom: d1, productionDateTo: d1 };
    for (const [path, lineOf] of [
      ['work-orders', (body: { items: { lines: { itemId: number }[] }[] }) => body.items[0].lines.find((line) => line.itemId === Number(fx.items.X))],
      ['items', (body: { items: { itemId: number }[] }) => body.items.find((line) => line.itemId === Number(fx.items.X))],
    ] as const) {
      const { body } = await request(app.getHttpServer()).get(`/api/logistics/material-readiness/${path}`).query(range).set('Cookie', fx.replenishmentCookie).expect(200);
      const validate = contractValidator('logistics-01자재창고.json', `GET /logistics/material-readiness/${path}`);
      expect(validate(body) ? [] : validate.errors).toEqual([]);
      expect(lineOf(body)).toMatchObject({ pendingIssueQty: 8, shortageQty: 12, requestedNoStockQty: 12 });
    }

    // 12 가 들어오면 같은 요청으로 온다 — 부족이 사라지고 새 요청은 없다.
    await fx.stock(s.mat, 'X', 12);
    const after = (await readinessLines(prisma, { plantId: s.plantId, timezone: HANOI, days })).find((line) => line.itemId === fx.items.X);
    expect([after?.pendingIssueQty, after?.shortageQty, after?.requestedNoStockQty].map(Number)).toEqual([20, 0, 0]);
  });

  it('추적 W/O 는 차감 창고 정책이 없는 공장이면 요청하지 않는다', async () => {
    const s = await site('E', false);
    await fx.stock(s.mat, 'X', 100);
    const wo = await trackingWorkOrder(s, d1, 10);

    expect(await materials.requestFor(wo)).toEqual([]);
    expect(await demandRequests(wo)).toEqual([]);
  });

  describe('사람이 배포한 W/O (사용자 결정 2026-12-26)', () => {
    const planned = (s: Site, operation = 'XYZ') => fx.workOrder({ plantKey: s.key, lineId: s.lineId, operation, productionDate: d1 });

    it('배포하면 생산창고에 모자란 양을 자재창고에 바로 요청한다 — W/O 를 취소하면 그 요청도 취소한다', async () => {
      const s = await site('M', false);
      await fx.stock(s.prod, 'X', 5);
      await fx.stock(s.mat, 'X', 100);
      await fx.stock(s.mat, 'Y', 4);
      const wo = await planned(s);

      await fx.release(wo).expect(200);

      const [made, ...rest] = await demandRequests(wo);
      expect(rest).toEqual([]);
      expect(made).toMatchObject({
        request_type_code: 'REPLENISHMENT', replenishment_origin_code: 'AUTO', source_warehouse_id: s.mat.warehouseId, requested_by: expect.any(BigInt),
        remarks: `W/O 배포 — ${await workOrderNo(wo)}`, required_at: zonedToUtc(issueWorkDate(d1, days, 2), '00:00:00', HANOI),
      });
      // X 20 − 생산창고 5 · Y 는 자재창고에 4 뿐이어도 10 모두 · Z 는 기본 자재 창고도 재고도 없어 요청하지 않는다.
      expect(linesOf(made)).toEqual([[fx.items.X, 15, 0], [fx.items.Y, 10, 0]]);

      const { version_no: version } = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: wo } });
      await app.get(WorkOrderCancelService).cancel(Number(wo), version, { reasonCode: 'PLAN_CHANGE' });
      expect((await demandRequests(wo)).map((row) => row.status_code)).toEqual(['CANCELLED']);
    });

    it('두 W/O 의 요청이 겹쳐도 합계는 모자란 양이다', async () => {
      const s = await site('S', false);
      await fx.stock(s.prod, 'X', 15);
      await fx.stock(s.mat, 'X', 100);
      const orders = [await planned(s, 'X20'), await planned(s, 'X20')];
      const afterRelease = jest.spyOn(materials, 'afterRelease').mockResolvedValue();
      for (const wo of orders) await fx.release(wo).expect(200);
      afterRelease.mockRestore();

      // 둘 다 두 W/O 의 부족(25)을 센 뒤 자재창고 잠금 앞에 세운다 — 다시 세지 않으면 20 씩 40 을 요청한다.
      await whileLocked(
        prisma,
        (tx) => tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`mir:${s.mat.warehouseId}:${fx.items.X}`}, 0))::text`,
        async (release) => {
          const running = Promise.all(orders.map((wo) => materials.requestFor(wo)));
          await untilLockWaits(prisma, 2);
          release();
          await running;
        },
      );

      const requested = (await Promise.all(orders.map(demandRequests))).flat().flatMap(linesOf).map(([, qty]) => Number(qty));
      expect(requested.sort((a, b) => a - b)).toEqual([5, 20]);
    });

    it('요청을 못 만들어도 배포는 된다', async () => {
      const s = await site('T', false);
      const spy = jest.spyOn(materials, 'requestFor').mockRejectedValueOnce(new Error('시험 — 요청 실패'));
      const wo = await planned(s, 'X20');

      await fx.release(wo).expect(200);

      expect(spy).toHaveBeenCalledTimes(1);
      spy.mockRestore();
      expect((await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: wo } })).status_code).toBe('RELEASED');
    });
  });

  it('W/O 를 취소하면 아직 안 집은 요청을 취소하고, 집기 시작한 요청은 그대로 둔다', async () => {
    const s = await site('F');
    const mat2 = await fx.warehouse(s.plantId, 'F-MAT2', 'MATERIAL');
    await fx.stock(s.mat, 'X', 100);
    await fx.stock(mat2, 'Y', 100);
    const wo = await trackingWorkOrder(s, d1, 10);
    await materials.requestFor(wo);
    const [forX, forY] = await demandRequests(wo);
    await fx.pickingLineFor(forY.material_issue_request_line[0].material_issue_request_line_id);
    await fx.pick(forY.material_issue_request_id, 3);
    const { version_no: version } = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: wo } });

    await app.get(WorkOrderCancelService).cancel(Number(wo), version, { reasonCode: 'PLAN_CHANGE' });

    const [x, y] = await demandRequests(wo);
    expect(x).toMatchObject({ status_code: 'CANCELLED', cancelled_at: expect.any(Date) });
    expect((await fx.pickings(forX.material_issue_request_id)).map((order) => order.status_code)).toEqual(['CANCELLED']);
    expect(y).toMatchObject({ status_code: forY.status_code, cancelled_at: null, closed_at: null });
  });

  describe('W/O 취소로 함께 취소된 다른 W/O 몫 (#538)', () => {
    const cancel = async (workOrderId: bigint) => {
      const { version_no: version } = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } });
      const cancels = app.get(WorkOrderCancelService);
      await cancels.afterCancel([await cancels.cancel(Number(workOrderId), version, { reasonCode: 'PLAN_CHANGE' })], null);
    };
    const shortLines = async (s: Site) => (await readinessLines(prisma, { plantId: s.plantId, timezone: HANOI, days })).filter((line) => line.shortageQty.gt(0));
    /** X 를 대차 100 개 단위로 요청한다 — 앞 W/O 의 요청이 올라 뒤 W/O 를 덮는다. */
    const withCart = async (run: () => Promise<void>) => {
      await prisma.item.update({ where: { item_id: fx.items.X }, data: { cart_load_qty: 100 } });
      try { await run(); } finally { await prisma.item.update({ where: { item_id: fx.items.X }, data: { cart_load_qty: null } }); }
    };

    it('앞 W/O 의 올린 요청이 덮던 뒤 W/O 의 부족분을 뒤 W/O 이름으로 새로 요청한다 — 두 번째 뒤 W/O 는 그 요청이 다시 덮는다', () => withCart(async () => {
      const s = await site('RA');
      await fx.stock(s.mat, 'X', 1000);
      await fx.stock(s.prod, 'Y', 1000);
      const first = await trackingWorkOrder(s, d1, 10);
      const second = await trackingWorkOrder(s, d2, 15);
      const third = await trackingWorkOrder(s, d2, 5);
      for (const wo of [first, second, third]) await materials.requestFor(wo);
      expect((await demandRequests(first)).map(linesOf)).toEqual([[[fx.items.X, 100, 0]]]);
      expect([...(await demandRequests(second)), ...(await demandRequests(third))]).toEqual([]);

      await cancel(first);

      expect((await demandRequests(first)).map((row) => row.status_code)).toEqual(['CANCELLED']);
      const [made, ...rest] = await demandRequests(second);
      expect(rest).toEqual([]);
      expect(made).toMatchObject({ status_code: 'REGISTERED', source_warehouse_id: s.mat.warehouseId, remarks: `W/O 취소 재요청 — ${await workOrderNo(second)}` });
      expect(linesOf(made)).toEqual([[fx.items.X, 100, 0]]);
      expect((await fx.pickings(made.material_issue_request_id)).map((order) => order.status_code)).toEqual(['REGISTERED']);
      expect(await demandRequests(third)).toEqual([]);
      expect(await shortLines(s)).toEqual([]);
    }));

    it('뒤 W/O 가 이미 다른 요청이나 재고로 덮이면 새로 요청하지 않는다', async () => {
      const s = await site('RB');
      await fx.stock(s.prod, 'X', 20);
      await fx.stock(s.mat, 'X', 100);
      await fx.stock(s.mat, 'Y', 100);
      const first = await trackingWorkOrder(s, d1, 10);
      const second = await trackingWorkOrder(s, d2, 10);
      await materials.requestFor(first);
      await materials.requestFor(second);
      const before = await demandRequests(second);

      await cancel(first);

      expect(await demandRequests(second)).toEqual(before);
      expect(await shortLines(s)).toEqual([]);
    });

    it('피킹을 시작한 요청은 취소되지 않아 새로 요청하지 않는다', () => withCart(async () => {
      const s = await site('RC');
      await fx.stock(s.mat, 'X', 1000);
      await fx.stock(s.prod, 'Y', 1000);
      const first = await trackingWorkOrder(s, d1, 10);
      const second = await trackingWorkOrder(s, d2, 15);
      await materials.requestFor(first);
      await fx.pick((await demandRequests(first))[0].material_issue_request_id, 3);

      await cancel(first);

      expect((await demandRequests(first)).map((row) => row.status_code)).toEqual(['REGISTERED']);
      expect(await demandRequests(second)).toEqual([]);
    }));

    it('한 W/O 의 새 요청을 못 만들어도 취소는 되고 다음 W/O 는 요청한다', () => withCart(async () => {
      const s = await site('RD');
      await fx.stock(s.mat, 'X', 1000);
      await fx.stock(s.prod, 'Y', 1000);
      const first = await trackingWorkOrder(s, d1, 10);
      const second = await trackingWorkOrder(s, d2, 15);
      const third = await trackingWorkOrder(s, d2, 5);
      await materials.requestFor(first);
      const spy = jest.spyOn(materials, 'requestFor').mockRejectedValueOnce(new Error('시험 — 요청 실패'));

      await cancel(first);

      expect(spy).toHaveBeenCalledTimes(2);
      spy.mockRestore();
      expect((await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: first } })).status_code).toBe('CANCELLED');
      expect(await demandRequests(second)).toEqual([]);
      expect((await demandRequests(third)).map((row) => row.status_code)).toEqual(['REGISTERED']);
    }));

    it('새 요청을 만드는 사이 그 W/O 도 취소되면 요청을 남기지 않는다', () => withCart(async () => {
      const s = await site('RE');
      await fx.stock(s.mat, 'X', 1000);
      await fx.stock(s.prod, 'Y', 1000);
      const first = await trackingWorkOrder(s, d1, 10);
      const second = await trackingWorkOrder(s, d2, 15);
      await materials.requestFor(first);
      const { version_no: version } = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: second } });
      const numbering = app.get(NumberingService);
      const nextMany = numbering.nextMany.bind(numbering);
      // 부족을 센 뒤, 요청을 쓰기 전에 뒤 W/O 를 취소한다.
      const spy = jest.spyOn(numbering, 'nextMany').mockImplementationOnce(async (...args) => {
        await app.get(WorkOrderCancelService).cancel(Number(second), version, { reasonCode: 'PLAN_CHANGE' });
        return nextMany(...args);
      });

      await cancel(first);

      expect(spy).toHaveBeenCalled();
      spy.mockRestore();
      expect(await demandRequests(second)).toEqual([]);
    }));
  });

  /** 연동 마감 — 양품이 없어 미달이다. */
  async function close(workOrderId: bigint): Promise<void> {
    const worker = await prisma.worker.upsert({
      where: { worker_no: `${PREFIX}-W` }, update: {},
      create: { worker_no: `${PREFIX}-W`, worker_name: '마감시험', business_unit_id: fx.ids.unit, plant_id: sites.A.plantId, status_code: 'EMPLOYED' },
    });
    await prisma.$transaction((tx) => app.get(WorkOrderCloseService).closeWithin(
      tx, Number(workOrderId), { remainderDispositionCode: 'WRITE_OFF', reasonCode: 'OTHER' }, worker.worker_id,
    ));
  }

  it('W/O 를 마감하면 안 집은 요청은 취소하고 피킹 지시도 닫는다 — 다른 W/O 의 요청은 그대로다', async () => {
    const s = await site('G');
    await fx.stock(s.mat, 'X', 100);
    await fx.stock(s.mat, 'Y', 100);
    const ended = await trackingWorkOrder(s, d1, 10);
    const other = await trackingWorkOrder(s, d2, 10);
    await materials.requestFor(ended);
    await materials.requestFor(other);

    await close(ended);

    const [mine] = await demandRequests(ended);
    expect(mine).toMatchObject({ status_code: 'CANCELLED', cancelled_at: expect.any(Date), closed_at: null });
    expect((await fx.pickings(mine.material_issue_request_id)).map((order) => order.status_code)).toEqual(['CANCELLED']);
    const [kept] = await demandRequests(other);
    expect(kept).toMatchObject({ status_code: 'REGISTERED', cancelled_at: null, closed_at: null });
    expect((await fx.pickings(kept.material_issue_request_id)).map((order) => order.status_code)).toEqual(['REGISTERED']);
  });

  it('W/O 를 마감하면 일부 집은 요청은 나머지만 닫는다 — 집은 양은 마감 뒤에도 출고되고 지시서가 닫힌다', async () => {
    const s = await site('H');
    await fx.stock(s.mat, 'X', 100);
    const wo = await trackingWorkOrder(s, d1, 10);
    await materials.requestFor(wo);
    const [made] = await demandRequests(wo);
    await fx.pick(made.material_issue_request_id, 6);

    await close(wo);

    const requestId = made.material_issue_request_id;
    expect((await demandRequests(wo))[0]).toMatchObject({ status_code: 'REGISTERED', closed_at: expect.any(Date), close_reason_code: 'WO_CLOSED', cancelled_at: null });
    const [order] = await fx.pickings(requestId);
    expect(order.status_code).toBe('REGISTERED');
    expect(order.picking_line.map((line) => [line.planned_qty.toNumber(), line.picked_qty.toNumber()])).toEqual([[6, 6]]);
    // 닫은 14 는 자재창고 출고 예정에서 빠진다 — 재고 100 − 집은 6.
    expect((await materialStocks(prisma, [{ plantId: s.plantId, warehouseId: s.prod.warehouseId, itemId: fx.items.X }])).get(pairKey(s.prod.warehouseId, fx.items.X))?.map((m) => m.qty.toNumber())).toEqual([94]);

    await fx.issue(requestId, 6);

    expect((await demandRequests(wo))[0].material_issue_request_line[0].issued_qty.toNumber()).toBe(6);
    expect((await fx.pickings(requestId))[0].status_code).not.toBe('REGISTERED');
  });

  it('W/O 를 마감할 때 집은 양이 이미 다 나갔으면 나머지를 닫으면서 지시서도 닫는다', async () => {
    const s = await site('I');
    await fx.stock(s.mat, 'X', 100);
    const wo = await trackingWorkOrder(s, d1, 10);
    await materials.requestFor(wo);
    const [made] = await demandRequests(wo);
    await fx.pick(made.material_issue_request_id, 6);
    await fx.issue(made.material_issue_request_id, 6);

    await close(wo);

    expect((await demandRequests(wo))[0]).toMatchObject({ closed_at: expect.any(Date), close_reason_code: 'WO_CLOSED' });
    const [order] = await fx.pickings(made.material_issue_request_id);
    expect(['REGISTERED', 'CANCELLED']).not.toContain(order.status_code);
  });
});
