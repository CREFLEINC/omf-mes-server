/**
 * 반납 입고 × W/O 자재 넘김(W/O 배포 자재 부족 개편 ⑥-3 · 사용자 결정 2026-12-10 · #489) — 일부만 넘긴 LOT 은 보낸 W/O 와 받은 W/O 가 함께 가지고,
 * 반납은 가장 늦게 받은 W/O 부터 그 몫만큼 나눠 귀속된다.
 * 넘김 등록 규칙(같은 라인 · 자재 명세)은 `wo-material-transfer.e2e-spec.ts` 가 본다 — 여기서는 넘김 행을 직접 넣고 귀속만 본다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { materialLotLabelQty } from '../src/core/lot';
import { PrismaService } from '../src/prisma/prisma.service';
import { remainingQty } from '../src/production/work-order/close-adjustment/close-adjustment-rules';
import { loadIssuedLots, loadIssuedLotsMany } from '../src/production/work-order/issued-lots';
import { MaterialReturnFixture, RETURNS } from './support/material-return-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const CONTRACT = 'production-02생산실행.json';

describe('반납 입고 — 넘긴 LOT 의 귀속 (e2e)', () => {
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

  type WorkOrder = { workOrderId: bigint; workOrderNo: string };
  const handOver = async (from: WorkOrder, to: WorkOrder, lotId: bigint, qty: number) => {
    const lot = await prisma.lot.findUniqueOrThrow({ where: { lot_id: lotId } });
    return prisma.work_order_close_adjustment.create({ data: {
      work_order_id: from.workOrderId, to_work_order_id: to.workOrderId, kind_code: 'TRANSFER', item_id: lot.item_id, lot_id: lotId, qty, uom_id: lot.uom_id,
      terminal_kind_code: 'POP', worker_id: fx.pop.workerId,
    } });
  };
  const holder = async (lotNo: string) => {
    const response = await fx.lookup(lotNo).expect(200);
    expect(contractValidator(CONTRACT, 'GET /production/material-returns/lot-lookup')(response.body)).toBe(true);
    return [response.body.workOrder.workOrderId, response.body.returnableQty];
  };
  const foundWorkOrders = async (among: WorkOrder[]) => {
    const response = await fx.as(fx.http().get(`${RETURNS}/work-orders`).query({ q: `${fx.run}-WO`, size: 100 }), fx.pop).expect(200);
    const mine = new Set(among.map((wo) => Number(wo.workOrderId)));
    return (response.body.items as { workOrderId: number }[]).map((row) => row.workOrderId).filter((id) => mine.has(id));
  };
  const lotsOf = async (workOrder: WorkOrder) => {
    const response = await fx.as(fx.http().get(`${RETURNS}/work-orders/${workOrder.workOrderId}/lots`), fx.pop).expect(200);
    expect(contractValidator(CONTRACT, 'GET /production/material-returns/work-orders/{workOrderId}/lots')(response.body)).toBe(true);
    return (response.body.items as { lotId: number; issueQty: number; returnableQty: number; goodsIssueLineId: number }[])
      .map((row) => [row.lotId, row.issueQty, row.returnableQty, row.goodsIssueLineId]);
  };
  /** 최종 마감 셈이 읽는 그 W/O · LOT 의 재료 — [출고, 받은 넘김, 보낸 넘김, 창고 반납, 남은 양]. */
  const tally = async (workOrder: WorkOrder, lotId: bigint) => {
    const facts = await prisma.$transaction((tx) => loadIssuedLots(tx, workOrder.workOrderId));
    const row = facts.lots.find((issued) => issued.lotId === lotId)?.tally;
    return row === undefined ? null : [row.issued, row.transferredIn, row.transferredOut, row.warehouseReturn, remainingQty(row)].map(Number);
  };

  it('일부만 넘기면 보낸 W/O 남은 양도 반납할 수 있다 — LOT 조회는 두 몫의 합, 반납은 받은 W/O 부터 나눠 귀속, 최종 마감 셈과 맞는다', async () => {
    const a = await fx.workOrder();
    const b = await fx.workOrder();
    const lot = await fx.lot('A');
    const { goodsIssueLineId } = await fx.issue(lot.lotId, 100, a.workOrderId);
    await fx.receive([{ lotId: lot.lotId, returnQty: 30 }]).expect(201);
    expect(await holder(lot.lotNo)).toEqual([Number(a.workOrderId), 70]);

    await handOver(a, b, lot.lotId, 20);
    expect(await holder(lot.lotNo)).toEqual([Number(b.workOrderId), 70]);
    expect((await foundWorkOrders([a, b])).sort()).toEqual([Number(a.workOrderId), Number(b.workOrderId)].sort());
    expect(await lotsOf(a)).toEqual([[Number(lot.lotId), 80, 50, Number(goodsIssueLineId)]]);
    expect(await lotsOf(b)).toEqual([[Number(lot.lotId), 20, 20, Number(goodsIssueLineId)]]);
    // 넘겨받은 W/O 의 최근 출고 시각은 넘김 시각이다 — 출고가 기간 밖이어도 나온다.
    const recent = await fx.as(fx.http().get(`${RETURNS}/work-orders`).query({ q: `${fx.run}-WO`, lastIssuedDateFrom: new Date().toISOString().slice(0, 10) }), fx.pop).expect(200);
    expect(recent.body.items.map((row: { workOrderId: number }) => row.workOrderId)).toEqual([Number(b.workOrderId)]);

    // 가진 양 합보다 많이는 못 받고, 고른 W/O 는 그 몫까지만 받는다.
    const over = await fx.receive([{ lotId: lot.lotId, returnQty: 71 }]).expect(400);
    expect(over.body.errors[0]).toMatchObject({ field: 'lines[0].returnQty', code: 'RANGE' });
    const overPicked = await fx.receive([{ lotId: lot.lotId, returnQty: 21, workOrderId: b.workOrderId }]).expect(400);
    expect(overPicked.body.errors[0]).toMatchObject({ field: 'lines[0].returnQty', code: 'RANGE' });
    const outsider = await fx.workOrder();
    const mismatch = await fx.receive([{ lotId: lot.lotId, returnQty: 5, workOrderId: outsider.workOrderId }]).expect(400);
    expect(mismatch.body.errors[0]).toMatchObject({ field: 'lines[0].workOrderId', code: 'WORK_ORDER_MISMATCH' });

    const picked = await fx.receive([{ lotId: lot.lotId, returnQty: 15, workOrderId: b.workOrderId }]).expect(201);
    expect(await fx.returnLines(picked.body.materialReturnId)).toEqual([expect.objectContaining({
      work_order_id: b.workOrderId, goods_issue_line_id: goodsIssueLineId, attribution_code: 'WORK_ORDER_PICKED',
    })]);
    // LOT 스캔 반납이 받은 W/O 몫(5)을 넘으면 나머지는 보낸 W/O 에 귀속된다 — 원장 한 줄을 두 반납 줄이 함께 가리킨다.
    const split = await fx.receive([{ lotId: lot.lotId, returnQty: 25 }]).expect(201);
    const lines = await fx.returnLines(split.body.materialReturnId);
    expect(lines.map((line) => [line.work_order_id, Number(line.return_qty), line.attribution_code])).toEqual([
      [b.workOrderId, 5, 'AUTO_LATEST_ISSUE'], [a.workOrderId, 20, 'AUTO_LATEST_ISSUE'],
    ]);
    expect(lines[0].inventory_transaction_line_id).not.toBeNull();
    expect(lines[1].inventory_transaction_line_id).toBe(lines[0].inventory_transaction_line_id);
    expect([await fx.attributedSum(a.workOrderId, lot.lotId), await fx.attributedSum(b.workOrderId, lot.lotId)]).toEqual([50, 20]);
    expect(await holder(lot.lotNo)).toEqual([Number(a.workOrderId), 30]);
    expect(await lotsOf(b)).toEqual([]);
    // B 는 아직 그 LOT 을 가졌지만 몫을 다 반납했다 — 남의 W/O(WORK_ORDER_MISMATCH)가 아니라 반납할 양이 없는 것(RANGE · 반납 가능 0)이다.
    const spent = await fx.receive([{ lotId: lot.lotId, returnQty: 1, workOrderId: b.workOrderId }]).expect(400);
    expect(spent.body.errors[0]).toMatchObject({ field: 'lines[0].returnQty', code: 'RANGE' });
    // 실적이 아니라 자기 몫을 다 반납해 0 이다 — LOT 상한 문구.
    expect(spent.body.errors[0].message).toBe('출고된 양보다 많이 반납할 수 없습니다 (반납 가능 0)');
    // 최종 마감 셈이 읽는 값 — 두 W/O 가 자기 반납만 빼고, 남은 양 합이 PDA 반납 가능 양과 같다.
    expect(await tally(a, lot.lotId)).toEqual([100, 0, 20, 50, 30]);
    expect(await tally(b, lot.lotId)).toEqual([0, 20, 0, 20, 0]);
  });

  it('#1866 현장 반납 미입고 LOT 만 W/O 별로 고르고 전량 입고되면 기본 목록에만 남는다', async () => {
    const a = await fx.workOrder();
    const b = await fx.workOrder();
    const lot = await fx.lot('A');
    const other = await fx.lot('A');
    await fx.issue(lot.lotId, 100, a.workOrderId);
    await fx.issue(other.lotId, 50, a.workOrderId);
    await handOver(a, b, lot.lotId, 20);
    const stock = await prisma.lot.findUniqueOrThrow({ where: { lot_id: lot.lotId } });
    await prisma.work_order_close_adjustment.create({ data: {
      work_order_id: a.workOrderId, kind_code: 'FIELD_RETURN', item_id: stock.item_id, lot_id: lot.lotId, qty: 30, uom_id: stock.uom_id,
      terminal_kind_code: 'POP', worker_id: fx.pop.workerId,
    } });

    const orders = (scope?: string) => fx.as(fx.http().get(`${RETURNS}/work-orders`).query({ q: a.workOrderNo, scope }), fx.pop);
    const lots = (wo: WorkOrder, scope?: string) => fx.as(fx.http().get(`${RETURNS}/work-orders/${wo.workOrderId}/lots`).query({ scope }), fx.pop);
    const scope = 'fieldReturn';
    await orders('other').expect(400);
    await lots(a, 'other').expect(400);
    expect((await orders().expect(200)).body.items).toMatchObject([{ workOrderId: Number(a.workOrderId), returnableLotCount: 2 }]);
    expect((await lots(a).expect(200)).body.items).toHaveLength(2);
    expect((await orders(scope).expect(200)).body).toMatchObject({ page: { total: 1 }, items: [{ returnableLotCount: 1 }] });
    expect((await lots(a, scope).expect(200)).body.items).toMatchObject([{ lotId: Number(lot.lotId), fieldReturnPendingQty: 30 }]);
    expect((await lots(b, scope).expect(200)).body.items).toEqual([]);

    await fx.receive([{ lotId: lot.lotId, returnQty: 30, workOrderId: a.workOrderId }]).expect(201);
    expect((await orders(scope).expect(200)).body).toMatchObject({ page: { total: 0 }, items: [] });
    expect((await lots(a, scope).expect(200)).body.items).toEqual([]);
    expect((await lots(a).expect(200)).body.items).toHaveLength(2);
  });

  it('#514 보낸 W/O 에서 현장 반납했으면 LOT 스캔 반납은 그 양까지 그 W/O 에 붙고, 넘는 양만 지금처럼 받은 W/O 부터다', async () => {
    const a = await fx.workOrder();
    const b = await fx.workOrder();
    const lot = await fx.lot('A');
    await fx.issue(lot.lotId, 100, a.workOrderId);
    await handOver(a, b, lot.lotId, 20);
    // 넘긴 뒤 보낸 W/O 에서 70 을 POP 현장 반납했다.
    const stock = await prisma.lot.findUniqueOrThrow({ where: { lot_id: lot.lotId } });
    await prisma.work_order_close_adjustment.create({ data: {
      work_order_id: a.workOrderId, kind_code: 'FIELD_RETURN', item_id: stock.item_id, lot_id: lot.lotId, qty: 70, uom_id: stock.uom_id,
      terminal_kind_code: 'POP', worker_id: fx.pop.workerId,
    } });
    // LOT 조회는 현장 반납한 W/O 를 먼저 귀속될 W/O 로 보인다.
    expect(await holder(lot.lotNo)).toEqual([Number(a.workOrderId), 100]);

    const exact = await fx.receive([{ lotId: lot.lotId, returnQty: 60 }]).expect(201);
    expect((await fx.returnLines(exact.body.materialReturnId)).map((line) => [line.work_order_id, Number(line.return_qty), line.attribution_code])).toEqual([
      [a.workOrderId, 60, 'AUTO_LATEST_ISSUE'],
    ]);
    expect((await fx.lookup(lot.lotNo).expect(200)).body.fieldReturnPendingQty).toBe(10);
    for (const [wo, pending] of [[a, 10], [b, 0]] as const) {
      const response = await fx.as(fx.http().get(`${RETURNS}/work-orders/${wo.workOrderId}/lots`), fx.pop).expect(200);
      expect(response.body.items).toContainEqual(expect.objectContaining({ lotId: Number(lot.lotId), fieldReturnPendingQty: pending }));
    }
    // 현장 반납이 10 남았다 — 25 를 받으면 10 은 보낸 W/O, 넘는 15 는 받은 W/O 부터(받은 W/O 몫 20 안).
    const over = await fx.receive([{ lotId: lot.lotId, returnQty: 25 }]).expect(201);
    expect((await fx.returnLines(over.body.materialReturnId)).map((line) => [line.work_order_id, Number(line.return_qty)])).toEqual([
      [b.workOrderId, 15], [a.workOrderId, 10],
    ]);
    expect(await tally(a, lot.lotId)).toEqual([100, 0, 20, 70, 10]);
    expect(await tally(b, lot.lotId)).toEqual([0, 20, 0, 15, 5]);
  });

  it('W/O 마다 나뉜 반납 한 건의 라벨 수량은 그 반납 줄들의 합이다 — 재고가 없을 때 마지막 줄 하나만 찍지 않는다', async () => {
    const a = await fx.workOrder();
    const b = await fx.workOrder();
    const lot = await fx.lot('A');
    await fx.issue(lot.lotId, 100, a.workOrderId);
    await handOver(a, b, lot.lotId, 20);
    const split = await fx.receive([{ lotId: lot.lotId, returnQty: 25 }]).expect(201);
    expect((await fx.returnLines(split.body.materialReturnId)).map((line) => Number(line.return_qty))).toEqual([20, 5]);
    // 반납한 실물이 다른 곳으로 다 나가 재고가 없을 때 — 라벨은 마지막 반납 한 건의 수량(25)이다.
    await prisma.inventory_balance.updateMany({ where: { lot_id: lot.lotId }, data: { on_hand_qty: 0 } });
    expect(Number((await materialLotLabelQty(prisma, [lot.lotId])).get(lot.lotId))).toBe(25);
  });

  it('받은 W/O 가 또 넘기면 세 W/O 가 함께 가지고, 넘김이 취소되면 앞 W/O 로 돌아온다 — 다시 출고된 LOT 은 그 전 출고 때의 넘김을 보지 않는다', async () => {
    const [a, b, c, d] = [await fx.workOrder(), await fx.workOrder(), await fx.workOrder(), await fx.workOrder()];
    const lot = await fx.lot('A');
    await fx.issue(lot.lotId, 100, a.workOrderId);
    await handOver(a, b, lot.lotId, 20);
    const onward = await handOver(b, c, lot.lotId, 5);
    expect(await holder(lot.lotNo)).toEqual([Number(c.workOrderId), 100]);
    expect((await foundWorkOrders([a, b, c])).sort()).toEqual([a, b, c].map((wo) => Number(wo.workOrderId)).sort());
    expect(await lotsOf(b)).toEqual([[Number(lot.lotId), 15, 15, expect.any(Number)]]);

    await prisma.work_order_close_adjustment.update({
      where: { work_order_close_adjustment_id: onward.work_order_close_adjustment_id }, data: { cancelled_at: new Date() },
    });
    expect(await holder(lot.lotNo)).toEqual([Number(b.workOrderId), 100]);
    expect(await lotsOf(c)).toEqual([]);

    await fx.receive([{ lotId: lot.lotId, returnQty: 100 }]).expect(201);
    expect([await fx.attributedSum(a.workOrderId, lot.lotId), await fx.attributedSum(b.workOrderId, lot.lotId)]).toEqual([80, 20]);
    expect((await fx.lookup(lot.lotNo).expect(400)).body.errors[0].code).toBe('NOTHING_TO_RETURN');
    // 창고로 돌아온 LOT 이 다른 W/O 로 다시 나갔다 — 옛 넘김(A → B)은 이 출고와 무관하다.
    await fx.issue(lot.lotId, 20, d.workOrderId, { at: '2026-11-28T03:00:00.000Z' });
    expect(await holder(lot.lotNo)).toEqual([Number(d.workOrderId), 20]);
    expect(await foundWorkOrders([a, b, c, d])).toEqual([Number(d.workOrderId)]);
  });

  it('받은 W/O 가 최종 마감됐으면 그 몫은 귀속 없음(NONE_FINALIZED)으로 받고, 넘는 양은 열린 보낸 W/O 에 귀속된다', async () => {
    const a = await fx.workOrder();
    const b = await fx.workOrder();
    const lot = await fx.lot('A');
    await fx.issue(lot.lotId, 100, a.workOrderId);
    await handOver(a, b, lot.lotId, 20);
    await fx.finalize(b.workOrderId);

    const looked = await fx.lookup(lot.lotNo).expect(200);
    expect(looked.body.workOrder).toMatchObject({ workOrderId: Number(b.workOrderId), finalized: true });
    expect(looked.body.returnableQty).toBe(100);
    const received = await fx.receive([{ lotId: lot.lotId, returnQty: 30 }]).expect(201);
    expect((await fx.returnLines(received.body.materialReturnId)).map((line) => [line.work_order_id, Number(line.return_qty), line.attribution_code])).toEqual([
      [null, 20, 'NONE_FINALIZED'], [a.workOrderId, 10, 'AUTO_LATEST_ISSUE'],
    ]);
    // 마감 W/O 몫은 귀속이 없어도 받은 양만큼만 받는다 — 남은 것은 보낸 W/O 몫.
    expect(await holder(lot.lotNo)).toEqual([Number(a.workOrderId), 70]);
    // 보낸 W/O 도 최종 마감되면 — 귀속 없음 반납 20 은 B 가 이미 떠안았다. A 에서 다시 빼지 않아 LOT 상한·품목 여지 모두 70 이다.
    await fx.finalize(a.workOrderId);
    expect(await holder(lot.lotNo)).toEqual([Number(a.workOrderId), 70]);
    expect(await lotsOf(a)).toEqual([[Number(lot.lotId), 80, 70, expect.any(Number)]]);
  });

  it('⭐ W/O 여럿을 한 번에 세도 하나씩 센 것과 같다 — 같은 LOT 을 나눠 가진 W/O 의 반납·넘김·투입이 섞이지 않는다', async () => {
    const [a, b] = [await fx.workOrder(), await fx.workOrder()];
    const lot = await fx.lot('A');
    await fx.issue(lot.lotId, 100, a.workOrderId);
    await handOver(a, b, lot.lotId, 20);
    const stock = await prisma.lot.findUniqueOrThrow({ where: { lot_id: lot.lotId } });
    await prisma.material_purge.create({
      data: {
        work_order_id: a.workOrderId, item_id: stock.item_id, lot_id: lot.lotId, purge_qty: 3, uom_id: stock.uom_id, reason_code: 'ETC',
        worker_id: fx.pop.workerId, occurred_at: new Date(), idempotency_key: `${fx.run}-many`,
      },
    });
    await prisma.material_consumption.create({ data: {
      consumption_no: `${fx.run}-many`, work_order_id: b.workOrderId, item_id: stock.item_id, lot_id: lot.lotId, input_qty: 5, uom_id: stock.uom_id,
      consumption_type_code: 'SCAN', status_code: 'POSTED', worker_id: fx.pop.workerId, occurred_at: new Date(), idempotency_key: `${fx.run}-many`,
    } });
    const ids = (await prisma.work_order.findMany({ where: { work_order_no: { contains: `${fx.run}-WO` } }, select: { work_order_id: true } })).map((row) => row.work_order_id);

    await prisma.$transaction(async (tx) => {
      const many = await loadIssuedLotsMany(tx, ids);
      expect(many.size).toBe(ids.length);
      for (const id of ids) expect(many.get(id)).toEqual(await loadIssuedLots(tx, id));
      const shared = [a, b].map((wo) => many.get(wo.workOrderId)?.lots.find((row) => row.lotId === lot.lotId)?.tally);
      expect(shared.map((row) => [Number(row?.purged), row?.scanned])).toEqual([[3, false], [0, true]]);
    });
  });
});
