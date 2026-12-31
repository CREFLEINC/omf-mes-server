/**
 * 생산 창고의 기본 자재 창고(사용자 결정 2026-12-26) — 보충 요청 네 곳(W/O 배포 때 · 자동 보충 · 자재 준비 · 창고를 비운 직접 요청)이
 * 관리 품목의 창고 → 기본 자재 창고 → 재고가 가장 많은 자재창고 순으로 고른다. 기본이 있으면 재고가 없어도 다른 창고로 가지 않는다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { workDateAfter } from '../src/core/calendar/issue-work-date';
import { ReleaseMaterialRequest } from '../src/logistics/material-readiness/release-material-request';
import { itemShortages } from '../src/logistics/material-readiness/item-shortage';
import { ReplenishmentRunService } from '../src/logistics/replenishment/replenishment-run.service';
import { localDate } from '../src/planning/production-plan/plan-window';
import { PrismaService } from '../src/prisma/prisma.service';
import { Place, ReplenishmentFixture } from './support/replenishment-fixture';

const PREFIX = `RDS${randomUUID().slice(0, 6)}`;
const HANOI = 'Asia/Ho_Chi_Minh';

describe('생산 창고의 기본 자재 창고 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: ReplenishmentFixture;
  let trackingBom: bigint;
  let productionDate: string;
  let seq = 0;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new ReplenishmentFixture(app, prisma, PREFIX);
    await fx.setup();
    // 제품 1 에 X 2 · Y 1.
    trackingBom = (await prisma.bom.create({
      data: {
        parent_item_id: fx.ids.fg, bom_code: `${PREFIX}-BOM-TR`, bom_version: 1, status_code: 'CONFIRMED',
        effective_from: new Date('2026-01-01T00:00:00.000Z'), base_qty: 1, base_uom_id: fx.ids.uom,
      },
    })).bom_id;
    await prisma.bom_component.createMany({
      data: (['X', 'Y'] as const).map((key, index) => ({
        bom_id: trackingBom, component_item_id: fx.items[key], required_qty: 2 - index, uom_id: fx.ids.uom, sequence_no: index + 1,
      })),
    });
    productionDate = workDateAfter(localDate(new Date(), HANOI), 5, 2);
  }, 120_000);

  afterAll(async () => {
    await fx.cleanup();
    await app.close();
  });

  interface Site { plantId: bigint; prod: Place; base: Place; other: Place; workOrderId: bigint }

  /** 공장 하나와 배포된 추적 W/O(제품 10 → X 20 · Y 10). 기본 자재 창고 BASE 에는 X 12, 다른 자재창고 OTHER 에는 X · Y 가 많다. */
  async function site(): Promise<Site> {
    const key = `S${++seq}`;
    const plantId = await fx.plant(key, HANOI);
    const prod = await fx.warehouse(plantId, `${key}-PROD`);
    const base = await fx.warehouse(plantId, `${key}-BASE`, 'MATERIAL');
    const other = await fx.warehouse(plantId, `${key}-OTHER`, 'MATERIAL');
    const lineId = await fx.line(key, `${key}-L`, await fx.department(`${key}-D`, [prod.warehouseId]));
    await prisma.warehouse.update({ where: { warehouse_id: prod.warehouseId }, data: { replenish_source_warehouse_id: base.warehouseId } });
    await prisma.operation_policy.create({
      data: { policy_code: 'BACKFLUSH_WAREHOUSE', plant_id: plantId, value_text: `${PREFIX}-${key}-PROD`, effective_from: new Date('2026-01-01') },
    });
    await fx.stock(base, 'X', 12);
    await fx.stock(other, 'X', 500);
    await fx.stock(other, 'Y', 500);
    const planId = await fx.plan(plantId, `${key}-TR`, fx.ids.unit);
    await prisma.production_plan.update({ where: { production_plan_id: planId }, data: { created_automatically: true, bom_id: trackingBom } });
    const workOrderId = await fx.workOrder({ plantKey: key, lineId, operation: 'XYZ', productionDate, planId });
    await prisma.work_order.update({ where: { work_order_id: workOrderId }, data: { order_qty: 10, status_code: 'RELEASED' } });
    return { plantId, prod, base, other, workOrderId };
  }

  /** 그 생산 창고로 낸 요청 줄 — [출고 자재 창고, 품목, 요청, 부족]. */
  async function requested(s: Site) {
    const lines = await prisma.material_issue_request_line.findMany({
      where: { material_issue_request: { location: { warehouse_id: s.prod.warehouseId } } },
      include: { material_issue_request: { select: { source_warehouse_id: true } } },
      orderBy: { material_issue_request_line_id: 'asc' },
    });
    return lines.map((l) => [l.material_issue_request.source_warehouse_id, l.item_id, l.requested_qty.toNumber(), l.shortage_qty.toNumber()]);
  }
  const askReadiness = (s: Site, item: 'X' | 'Y', qty: number) => request(app.getHttpServer())
    .post('/api/logistics/material-readiness/requests').set('Cookie', fx.replenishmentCookie).set('Idempotency-Key', randomUUID())
    .send({
      plantId: Number(s.plantId), productionDateFrom: productionDate, productionDateTo: productionDate,
      lines: [{ productionWarehouseId: Number(s.prod.warehouseId), itemId: Number(fx.items[item]), requestedQty: qty, carryUnitCount: null, workOrderId: null }],
    });
  const ask = (s: Site, item: 'X' | 'Y', qty: number, source?: bigint) => fx.create({ productionWarehouseId: s.prod.warehouseId, lines: [{ item, qty, source }] });

  it('W/O 배포 때 — 재고가 더 많은 창고가 아니라 기본 자재 창고에 모자란 양을 모두 요청한다, 거기 재고가 없는 자재도', async () => {
    const s = await site();
    await app.get(ReleaseMaterialRequest).requestFor(s.workOrderId);
    expect(await requested(s)).toEqual([[s.base.warehouseId, fx.items.X, 20, 0], [s.base.warehouseId, fx.items.Y, 10, 0]]);
  });

  it('자동 보충 — W/O 몫은 기본 자재 창고에 재고가 없어도 모두 요청하고, 다시 돌려도 더 요청하지 않는다', async () => {
    const s = await site();
    const run = () => app.get(ReplenishmentRunService).runNow(Number(s.prod.warehouseId), Number(fx.ids.user));
    const full = [[s.base.warehouseId, fx.items.X, 20, 0], [s.base.warehouseId, fx.items.Y, 10, 0]];
    expect((await run()).lines.map((l) => [l.resultCode, l.requestedQty])).toEqual([['CREATED', 20], ['CREATED', 10]]);
    expect(await requested(s)).toEqual(full);
    expect((await run()).lines).toEqual([]);
    expect(await app.get(ReleaseMaterialRequest).requestFor(s.workOrderId)).toEqual([]);
    expect(await requested(s)).toEqual(full);
  });

  it('자동 보충 — 최소 재고를 채우는 몫은 있는 만큼만 얹는다. W/O 가 부르지 않은 요청도 LOT 을 정하지 않은 품목 단위 지시서다(사용자 결정 2026-12-28)', async () => {
    const [mixed, plain] = [await site(), await site()];
    for (const s of [mixed, plain]) {
      await prisma.replenishment_item.create({
        data: { warehouse_id: s.prod.warehouseId, item_id: fx.items.X, reorder_point_qty: 5, target_qty: 50, source_warehouse_id: s.base.warehouseId },
      });
    }
    await fx.stock(mixed.base, 'X', 20);
    await prisma.work_order.update({ where: { work_order_id: plain.workOrderId }, data: { status_code: 'CANCELLED' } });
    for (const s of [mixed, plain]) await app.get(ReplenishmentRunService).runNow(Number(s.prod.warehouseId), Number(fx.ids.user));
    // W/O 몫 20 · 유지량까지 50 인데 재고 32 — 32 까지.
    expect(await requested(mixed)).toEqual([[mixed.base.warehouseId, fx.items.X, 32, 18], [mixed.base.warehouseId, fx.items.Y, 10, 0]]);
    expect(await requested(plain)).toEqual([[plain.base.warehouseId, fx.items.X, 12, 38]]);
    expect(await Promise.all([mixed, plain].map(orders))).toEqual([[{ item_level: true, _count: { picking_line: 0 } }], [{ item_level: true, _count: { picking_line: 0 } }]]);
  });

  /** 그 생산 창고로 낸 요청의 지시서. */
  const orders = (s: Site) => prisma.picking_order.findMany({
    where: { source_document_type_code: 'MATERIAL_ISSUE_REQUEST', warehouse_id: s.base.warehouseId }, select: { item_level: true, _count: { select: { picking_line: true } } },
  });

  it('자재 준비 — W/O 부족분까지는 재고가 없어도 요청하고, 그보다 많은 양과 이미 요청한 양은 있는 만큼만', async () => {
    const s = await site();
    await askReadiness(s, 'X', 30).expect(201);
    await askReadiness(s, 'Y', 7).expect(201);
    await askReadiness(s, 'Y', 7).expect(201);
    // Y 부족 10 을 모두 요청했다 — 더 요청할 것도 보낼 재고도 없다.
    await askReadiness(s, 'Y', 7).expect(400);
    expect(await requested(s)).toEqual([
      [s.base.warehouseId, fx.items.X, 20, 10], [s.base.warehouseId, fx.items.Y, 7, 0], [s.base.warehouseId, fx.items.Y, 3, 4],
    ]);
  });

  it('자재 준비 — 두 사람이 같이 눌러도 재고 없는 양이 두 번 쌓이지 않는다', async () => {
    const s = await site();
    const answers = await Promise.all([askReadiness(s, 'Y', 10), askReadiness(s, 'Y', 10)]);
    expect(answers.map((res) => res.status).filter((status) => status === 201)).toHaveLength(1);
    expect(await requested(s)).toEqual([[s.base.warehouseId, fx.items.Y, 10, 0]]);
  });

  it('직접 요청 · W/O 가 부르지 않은 자재 준비 — 창고를 고르지 않으면 기본 자재 창고, 거기 없으면 400 이고 직접 요청에서 고른 다른 창고는 받는다', async () => {
    const s = await site();
    await ask(s, 'X', 4).expect(201);
    await prisma.work_order.update({ where: { work_order_id: s.workOrderId }, data: { status_code: 'CANCELLED' } });
    const { warehouse_code: code } = await prisma.warehouse.findUniqueOrThrow({ where: { warehouse_id: s.base.warehouseId } });
    for (const refused of [await askReadiness(s, 'Y', 1).expect(400), await ask(s, 'Y', 1).expect(400)]) {
      expect(refused.body.errors).toEqual([expect.objectContaining({ field: 'lines[0].itemId', code: 'INVALID', message: expect.stringContaining(`기본 자재 창고 ${code} 에`) })]);
    }
    await ask(s, 'Y', 3, s.other.warehouseId).expect(201);
    expect(await requested(s)).toEqual([
      [s.base.warehouseId, fx.items.X, 4, 0], [s.other.warehouseId, fx.items.Y, 3, 0],
    ]);
  });

  /** 자재 준비의 자재 창고 여유와 공장의 부족 — [X 여유, Y 여유, X 부족, Y 부족]. */
  async function materialView(s: Site) {
    const res = await request(app.getHttpServer()).get('/api/logistics/material-readiness/work-orders').set('Cookie', fx.replenishmentCookie)
      .query({ plantId: Number(s.plantId), productionDateFrom: productionDate, productionDateTo: productionDate }).expect(200);
    const lines = res.body.items[0].lines as { itemId: number; materialWarehouseQty: number }[];
    const short = await itemShortages(prisma, s.plantId, [fx.items.X, fx.items.Y]);
    const keys = [fx.items.X, fx.items.Y];
    return [...keys.map((id) => lines.find((l) => l.itemId === Number(id))?.materialWarehouseQty), ...keys.map((id) => short.get(id)?.shortageQty.toNumber() ?? 0)];
  }

  it('자재 준비 · 부족 계산은 그 생산 창고가 요청할 수 있는 자재 창고의 재고만 센다', async () => {
    const s = await site();
    expect(await materialView(s)).toEqual([12, 0, 8, 10]);
    await fx.manage(s.prod.warehouseId, 'Y', s.other.warehouseId);
    expect(await materialView(s)).toEqual([12, 500, 8, 0]);
    await prisma.warehouse.update({ where: { warehouse_id: s.prod.warehouseId }, data: { replenish_source_warehouse_id: null } });
    expect(await materialView(s)).toEqual([512, 500, 0, 0]);
  });

  it('관리 품목은 품목에 정한 창고가 기본 자재 창고보다 먼저다', async () => {
    const [released, auto] = [await site(), await site()];
    for (const s of [released, auto]) await fx.manage(s.prod.warehouseId, 'X', s.other.warehouseId);
    await app.get(ReleaseMaterialRequest).requestFor(released.workOrderId);
    await app.get(ReplenishmentRunService).runNow(Number(auto.prod.warehouseId), Number(fx.ids.user));
    for (const s of [released, auto]) {
      const sourceOf = new Map((await requested(s)).map(([source, item]) => [item, source]));
      expect([sourceOf.get(fx.items.X), sourceOf.get(fx.items.Y)]).toEqual([s.other.warehouseId, s.base.warehouseId]);
    }
  });

  it.each([
    ['비었으면', (s: Site) => prisma.warehouse.update({ where: { warehouse_id: s.prod.warehouseId }, data: { replenish_source_warehouse_id: null } })],
    ['사용 중지면', (s: Site) => prisma.warehouse.update({ where: { warehouse_id: s.base.warehouseId }, data: { is_active: false } })],
  ])('기본 자재 창고가 %s 재고가 가장 많은 자재창고에서', async (_, change) => {
    const [released, auto] = [await site(), await site()];
    for (const s of [released, auto]) await change(s);
    await app.get(ReleaseMaterialRequest).requestFor(released.workOrderId);
    await app.get(ReplenishmentRunService).runNow(Number(auto.prod.warehouseId), Number(fx.ids.user));
    for (const s of [released, auto]) {
      expect((await requested(s)).sort((a, b) => Number(a[1]) - Number(b[1]))).toEqual(
        [[s.other.warehouseId, fx.items.X, 20, 0], [s.other.warehouseId, fx.items.Y, 10, 0]].sort((a, b) => Number(a[1]) - Number(b[1])),
      );
    }
  });
});
