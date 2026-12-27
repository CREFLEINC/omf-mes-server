import { randomUUID } from 'node:crypto';

import { INestApplication } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Test } from '@nestjs/testing';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { allocateStock } from '../src/core/picking';
import { PrismaService } from '../src/prisma/prisma.service';
import { MaterialIssueFixture } from './support/material-issue-fixture';

/** 앞쪽 LOT 만 읽는 배정(`earlyLots`)의 순서가 `lotOrder` 와 같은지 — 순서는 SQL 과 JS 두 곳에 적혀 있다. */
describe('LOT 배정 — 재고 LOT 이 요청보다 훨씬 많을 때 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: MaterialIssueFixture;

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new MaterialIssueFixture(app, prisma, `PEL${randomUUID().slice(0, 6)}`);
    await fx.setup();
  });
  afterAll(async () => {
    await fx.cleanup().finally(() => app.close());
  });

  /** LOT 10개씩 `count` 개. 늦게 넣은 LOT 일수록 생성일이 이르다 — id 순으로 읽으면 틀린다. */
  async function stocked(code: string, count: number) {
    const plantId = await fx.plant(code);
    const at = await fx.warehouse(plantId, code, 'PRODUCTION');
    const lots: bigint[] = [];
    for (let i = 0; i < count; i += 1) lots.push(await fx.stock(at, 'X', 10, `2026-10-${String(28 - i).padStart(2, '0')}T00:00:00Z`));
    const picked = async (qty: number, options: object = {}) => {
      const allocation = await allocateStock(prisma, {
        plantId, warehouseId: at.warehouseId, demands: [{ lineNo: 1, itemId: fx.items.X, uomId: fx.ids.uom, qty: new Prisma.Decimal(qty) }], ...options,
      });
      return { lots: allocation.orders.flatMap((o) => o.lines).map((l) => [lots.indexOf(l.lotId), l.plannedQty.toNumber()]), short: allocation.shortages.length };
    };
    return { at, lots, picked };
  }

  it('선입선출은 생성일, 선출(FEFO)은 유효기한 순이다', async () => {
    const { lots, picked } = await stocked('PEA', 12);
    expect(await picked(25)).toEqual({ lots: [[11, 10], [10, 10], [9, 5]], short: 0 });
    expect(await picked(25, { excludeLotIds: [lots[11]] })).toEqual({ lots: [[10, 10], [9, 10], [8, 5]], short: 0 });

    await prisma.item.update({ where: { item_id: fx.items.X }, data: { fifo_policy_code: 'FEFO' } });
    await prisma.lot.update({ where: { lot_id: lots[2] }, data: { expiry_date: new Date('2027-01-01') } });
    await prisma.lot.update({ where: { lot_id: lots[5] }, data: { expiry_date: new Date('2026-12-31') } });
    expect(await picked(25)).toEqual({ lots: [[5, 10], [2, 10], [11, 5]], short: 0 });
    await prisma.item.update({ where: { item_id: fx.items.X }, data: { fifo_policy_code: 'FIFO' } });
  });

  it('통째 배정은 마지막 LOT 의 다른 위치까지 잡고, 앞쪽 LOT 이 불량이면 뒤쪽까지 읽는다', async () => {
    const { at, lots, picked } = await stocked('PEB', 12);
    const other = await prisma.location.create({ data: { warehouse_id: at.warehouseId, location_code: `${fx.prefix}-B2`, location_name: 'B2', location_type_code: 'DEFAULT' } });
    const first = await prisma.inventory_balance.findFirstOrThrow({ where: { lot_id: lots[11] } });
    await prisma.inventory_balance.update({ where: { inventory_balance_id: first.inventory_balance_id }, data: { on_hand_qty: 4 } });
    const { inventory_balance_id: _id, available_qty: _qty, ...rest } = first;
    await prisma.inventory_balance.create({ data: { ...rest, location_id: other.location_id, on_hand_qty: 6 } });
    expect(await picked(3, { wholeLot: true })).toEqual({ lots: [[11, 4], [11, 6]], short: 0 });

    await prisma.lot.updateMany({ where: { lot_id: { in: lots.slice(4) } }, data: { status_code: 'DEFECTIVE' } });
    expect(await picked(25)).toEqual({ lots: [[3, 10], [2, 10], [1, 5]], short: 0 });
  });
});
