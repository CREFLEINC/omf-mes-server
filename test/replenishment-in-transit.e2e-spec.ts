/**
 * 보충 출고를 이동 중으로 보낸다(A2 · 사용자 결정 2026-12-20) — 공장 정책을 켜면 자재 창고 → 생산 창고 출고의 도착 줄이
 * `IN_TRANSIT` 으로 서고, 끄면 지금처럼 가용으로 선다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { ItemKey } from './support/material-issue-fixture';
import { Place, ReplenishmentFixture } from './support/replenishment-fixture';

const PREFIX = `RIT${randomUUID().slice(0, 6)}`;

describe('보충 출고 이동 중 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: ReplenishmentFixture;
  const w: Record<string, Place> = {};

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new ReplenishmentFixture(app, prisma, PREFIX);
    await fx.setup();
    fx.ids.p1 = await fx.plant('P1');
    w.PROD = await fx.warehouse(fx.ids.p1, 'PROD');
    w.MAT = await fx.warehouse(fx.ids.p1, 'MAT', 'MATERIAL');
    w.GEN = await fx.warehouse(fx.ids.p1, 'GEN');
    await fx.department('D', [w.PROD.warehouseId]);
    for (const item of ['X', 'Y', 'Z'] as const) {
      await fx.stock(w.MAT, item, 100);
      await fx.stock(w.GEN, item, 100);
    }
  });

  afterAll(async () => {
    await prisma.operation_policy.deleteMany({ where: { plant: { plant_code: { startsWith: PREFIX } } } });
    await fx.cleanup();
    await app.close();
  });

  async function switchTo(on: boolean): Promise<void> {
    await prisma.operation_policy.deleteMany({ where: { plant_id: fx.ids.p1 } });
    await prisma.operation_policy.create({
      data: { policy_code: 'REPLENISHMENT_IN_TRANSIT', plant_id: fx.ids.p1, value_boolean: on, effective_from: new Date('2026-01-01') },
    });
  }
  /** 보충 요청 → 피킹 → 출고 확정. 출고 id 를 낸다. */
  async function ship(item: ItemKey, qty: number, source: Place): Promise<number> {
    await fx.manage(w.PROD.warehouseId, item, source.warehouseId);
    const res = await fx.create({ productionWarehouseId: w.PROD.warehouseId, lines: [{ item, qty, source: source.warehouseId }] }).expect(201);
    const id = BigInt(res.body.requests[0].materialIssueRequestId);
    await fx.pick(id, qty);
    return (await fx.issue(id, qty)).body.goodsIssue.goodsIssueId as number;
  }
  const arrived = async (item: ItemKey) => {
    const rows = await prisma.inventory_balance.groupBy({
      by: ['inventory_status_code'],
      where: { warehouse_id: w.PROD.warehouseId, item_id: fx.items[item] },
      _sum: { on_hand_qty: true },
    });
    return Object.fromEntries(rows.map((r) => [r.inventory_status_code, r._sum.on_hand_qty?.toNumber() ?? 0]));
  };
  const inTransitFlag = async (goodsIssueId: number) =>
    (await prisma.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: goodsIssueId } })).in_transit;

  it('⭐ 정책을 켠 공장의 자재 창고 → 생산 창고 출고는 생산 창고에 IN_TRANSIT 으로 서고 in_transit 이 켜진다', async () => {
    await switchTo(true);
    const id = await ship('X', 30, w.MAT);

    expect(await arrived('X')).toEqual({ IN_TRANSIT: 30 });
    expect(await inTransitFlag(id)).toBe(true);
    const source = await prisma.inventory_balance.aggregate({ where: { warehouse_id: w.MAT.warehouseId, item_id: fx.items.X }, _sum: { on_hand_qty: true } });
    expect(source._sum.on_hand_qty?.toNumber()).toBe(70);
  });

  it('⭐ 정책을 끄면 지금처럼 가용으로 서고 in_transit 은 꺼져 있다', async () => {
    await switchTo(false);
    const id = await ship('Y', 20, w.MAT);

    expect(await arrived('Y')).toEqual({ AVAILABLE: 20 });
    expect(await inTransitFlag(id)).toBe(false);
  });

  it('출발이 자재 창고가 아니면 정책을 켜도 이동 중이 아니다', async () => {
    await switchTo(true);
    const id = await ship('Z', 10, w.GEN);

    expect(await arrived('Z')).toEqual({ AVAILABLE: 10 });
    expect(await inTransitFlag(id)).toBe(false);
  });
});
