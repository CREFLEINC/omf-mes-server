/**
 * 반납 입고 대기(omf-all-around#539) — 현장에서 반납했지만 창고가 아직 입고하지 않은 양을 출고 요청 화면 셋이 읽는 응답에 싣는다.
 * 보여 주기만 한다 — 들어올 양 · 쓸 수 있는 양의 줄은 그대로다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { pairKey } from '../src/core/material-issue/planned-stock';
import { FreeStockService } from '../src/logistics/material-issue-request/free-stock.service';
import { ReplenishmentArrivalService } from '../src/logistics/replenishment/replenishment-arrival.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { returnPendingStock } from '../src/production/material-return/return-pending-stock';
import { MaterialReturnFixture } from './support/material-return-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const CONTRACT = 'logistics-01자재창고.json';

describe('반납 입고 대기 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: MaterialReturnFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new MaterialReturnFixture(app, prisma);
    await fx.setup();
  });

  afterAll(async () => {
    await app.close();
  });

  /** 앞선 검사와 실행이 남긴 대기는 빼고 센다. */
  const pending = async (warehouseId = fx.ids.g): Promise<number> =>
    Number((await returnPendingStock(prisma, [fx.ids.g, fx.ids.g2], [fx.ids.itemA])).get(pairKey(warehouseId, fx.ids.itemA)) ?? 0);
  const fieldReturn = async (workOrderId: bigint, lotId: bigint, qty: number) => {
    const lot = await prisma.lot.findUniqueOrThrow({ where: { lot_id: lotId } });
    return prisma.work_order_close_adjustment.create({ data: {
      work_order_id: workOrderId, kind_code: 'FIELD_RETURN', item_id: lot.item_id, lot_id: lotId, qty, uom_id: lot.uom_id,
      terminal_kind_code: 'POP', worker_id: fx.pop.workerId,
    } });
  };
  const returned = async (qty: number) => {
    const { workOrderId } = await fx.workOrder();
    const lot = await fx.lot('A');
    await fx.issue(lot.lotId, 100, workOrderId);
    const row = await fieldReturn(workOrderId, lot.lotId, qty);
    return { workOrderId, lotId: lot.lotId, adjustmentId: row.work_order_close_adjustment_id };
  };

  it('현장 반납하면 내보낸 창고에 뜨고, 일부 입고하면 남은 만큼, 모두 입고하면 사라진다', async () => {
    const [before, elsewhere] = [await pending(), await pending(fx.ids.g2)];
    const { lotId } = await returned(40);
    expect(await pending()).toBe(before + 40);
    expect(await pending(fx.ids.g2)).toBe(elsewhere);
    await fx.receive([{ lotId, returnQty: 15 }]).expect(201);
    expect(await pending()).toBe(before + 25);
    await fx.receive([{ lotId, returnQty: 25 }]).expect(201);
    expect(await pending()).toBe(before);
  });

  it('현장 반납을 취소하거나 LOT 이 불량이면 세지 않는다', async () => {
    const before = await pending();
    const cancelled = await returned(10);
    const defective = await returned(20);
    expect(await pending()).toBe(before + 30);
    await prisma.work_order_close_adjustment.update({ where: { work_order_close_adjustment_id: cancelled.adjustmentId }, data: { cancelled_at: new Date() } });
    await prisma.lot.update({ where: { lot_id: defective.lotId }, data: { status_code: 'DEFECTIVE' } });
    expect(await pending()).toBe(before);
  });

  it('(대기 중 최종 마감이 막히기 전에) 최종 마감된 W/O 의 반납은 귀속 없이 입고돼도 대기에서 빠진다', async () => {
    const before = await pending();
    const { workOrderId, lotId } = await returned(30);
    await prisma.work_order_final_close.create({ data: { work_order_id: workOrderId, finalized_at: new Date(), method_code: 'MANUAL' } });
    expect(await pending()).toBe(before + 30);
    await fx.receive([{ lotId, returnQty: 30 }]).expect(201);
    expect(await pending()).toBe(before);
  });

  it('요청 화면이 읽는 응답에 싣고, 들어올 양과 쓸 수 있는 양의 줄은 바꾸지 않는다', async () => {
    const incoming = () => app.get(ReplenishmentArrivalService).incoming({
      plantId: Number(fx.ids.plant), productionWarehouseId: Number(fx.ids.g), itemIds: [Number(fx.ids.itemA)],
    });
    const free = () => app.get(FreeStockService).query({ warehouseIds: String(fx.ids.g), itemIds: String(fx.ids.itemA) });
    const [arrivalBefore, freeBefore, before] = [await incoming(), await free(), await pending()];
    await returned(12);
    const [arrival, stock] = [await incoming(), await free()];
    expect(arrival.items).toEqual([{ ...arrivalBefore.items[0], returnPendingQty: before + 12 }]);
    expect(stock.items).toEqual(freeBefore.items);
    expect(stock.returnPending).toEqual([{ warehouseId: Number(fx.ids.g), itemId: Number(fx.ids.itemA), returnPendingQty: before + 12 }]);
    expect(contractValidator(CONTRACT, 'GET /logistics/replenishment-requests/incoming')(arrival)).toBe(true);
    expect(contractValidator(CONTRACT, 'GET /logistics/material-issue-requests/free-stock')(stock)).toBe(true);
    const other = await app.get(ReplenishmentArrivalService).incoming({ plantId: Number(fx.ids.plant2), productionWarehouseId: Number(fx.ids.g), itemIds: [Number(fx.ids.itemA)] });
    expect(other.items[0].returnPendingQty).toBe(0);
  });
});
