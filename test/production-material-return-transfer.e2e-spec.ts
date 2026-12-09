/**
 * 반납 입고 × W/O 자재 넘김(W/O 배포 자재 부족 개편 ⑥-3 · 사용자 결정 2026-12-10) — 넘긴 LOT 의 창고 반납은 그 LOT 을 지금 가진 W/O 에 귀속된다.
 * 넘김 등록 규칙(같은 라인 · 자재 명세)은 `wo-material-transfer.e2e-spec.ts` 가 본다 — 여기서는 넘김 행을 직접 넣고 귀속만 본다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { remainingQty } from '../src/production/work-order/close-adjustment/close-adjustment-rules';
import { loadIssuedLots } from '../src/production/work-order/issued-lots';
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

  it('넘긴 LOT 의 창고 반납은 받은 W/O 에 귀속되고 반납 가능 양은 받은 양이다 — LOT 조회 · W/O 로 찾기 · 등록이 같은 W/O · 양을 내고, 넘기기 전 반납은 보낸 W/O 것으로 남는다', async () => {
    const a = await fx.workOrder();
    const b = await fx.workOrder();
    const lot = await fx.lot('A');
    const { goodsIssueLineId } = await fx.issue(lot.lotId, 100, a.workOrderId);
    await fx.receive([{ lotId: lot.lotId, returnQty: 30 }]).expect(201);
    expect(await holder(lot.lotNo)).toEqual([Number(a.workOrderId), 70]);

    await handOver(a, b, lot.lotId, 20);
    expect(await holder(lot.lotNo)).toEqual([Number(b.workOrderId), 20]);
    expect(await foundWorkOrders([a, b])).toEqual([Number(b.workOrderId)]);
    expect(await lotsOf(a)).toEqual([]);
    expect(await lotsOf(b)).toEqual([[Number(lot.lotId), 20, 20, Number(goodsIssueLineId)]]);

    // 보낸 W/O 를 골라 반납할 수 없고, 받은 양보다 많이 반납할 수 없다.
    const mismatch = await fx.receive([{ lotId: lot.lotId, returnQty: 5, workOrderId: a.workOrderId }]).expect(400);
    expect(mismatch.body.errors[0]).toMatchObject({ field: 'lines[0].workOrderId', code: 'WORK_ORDER_MISMATCH' });
    const over = await fx.receive([{ lotId: lot.lotId, returnQty: 21 }]).expect(400);
    expect(over.body.errors[0]).toMatchObject({ field: 'lines[0].returnQty', code: 'RANGE' });

    const received = await fx.receive([{ lotId: lot.lotId, returnQty: 15, workOrderId: b.workOrderId }]).expect(201);
    expect(await fx.returnLines(received.body.materialReturnId)).toEqual([expect.objectContaining({
      work_order_id: b.workOrderId, goods_issue_line_id: goodsIssueLineId, attribution_code: 'WORK_ORDER_PICKED',
    })]);
    expect([await fx.attributedSum(a.workOrderId, lot.lotId), await fx.attributedSum(b.workOrderId, lot.lotId)]).toEqual([30, 15]);
    expect(await holder(lot.lotNo)).toEqual([Number(b.workOrderId), 5]);
    expect(await lotsOf(b)).toEqual([[Number(lot.lotId), 20, 5, Number(goodsIssueLineId)]]);
    // 최종 마감 셈이 읽는 값 — 두 W/O 가 자기 반납만 뺀다.
    expect(await tally(a, lot.lotId)).toEqual([100, 0, 20, 30, 50]);
    expect(await tally(b, lot.lotId)).toEqual([0, 20, 0, 15, 5]);
  });

  it('받은 W/O 가 또 넘기면 마지막에 받은 W/O 가 가지고, 넘김이 취소되면 앞 W/O 로 돌아온다 — 다시 출고된 LOT 은 그 전 출고 때의 넘김을 보지 않는다', async () => {
    const [a, b, c, d] = [await fx.workOrder(), await fx.workOrder(), await fx.workOrder(), await fx.workOrder()];
    const lot = await fx.lot('A');
    await fx.issue(lot.lotId, 100, a.workOrderId);
    await handOver(a, b, lot.lotId, 20);
    const onward = await handOver(b, c, lot.lotId, 5);
    expect(await holder(lot.lotNo)).toEqual([Number(c.workOrderId), 5]);
    expect(await foundWorkOrders([a, b, c])).toEqual([Number(c.workOrderId)]);

    await prisma.work_order_close_adjustment.update({
      where: { work_order_close_adjustment_id: onward.work_order_close_adjustment_id }, data: { cancelled_at: new Date() },
    });
    expect(await holder(lot.lotNo)).toEqual([Number(b.workOrderId), 20]);

    await fx.receive([{ lotId: lot.lotId, returnQty: 20 }]).expect(201);
    expect((await fx.lookup(lot.lotNo).expect(400)).body.errors[0].code).toBe('NOTHING_TO_RETURN');
    // 창고로 돌아온 LOT 이 다른 W/O 로 다시 나갔다 — 옛 넘김(A → B)은 이 출고와 무관하다.
    await fx.issue(lot.lotId, 20, d.workOrderId, { at: '2026-11-28T03:00:00.000Z' });
    expect(await holder(lot.lotNo)).toEqual([Number(d.workOrderId), 20]);
    expect(await foundWorkOrders([a, b, c, d])).toEqual([Number(d.workOrderId)]);
  });

  it('받은 W/O 가 최종 마감됐으면 재고는 받고 귀속하지 않는다(NONE_FINALIZED) — 보낸 W/O 가 열려 있어도 보낸 W/O 로 가지 않는다', async () => {
    const a = await fx.workOrder();
    const b = await fx.workOrder();
    const lot = await fx.lot('A');
    await fx.issue(lot.lotId, 100, a.workOrderId);
    await handOver(a, b, lot.lotId, 20);
    await fx.finalize(b.workOrderId);

    const looked = await fx.lookup(lot.lotNo).expect(200);
    expect(looked.body.workOrder).toMatchObject({ workOrderId: Number(b.workOrderId), finalized: true });
    const received = await fx.receive([{ lotId: lot.lotId, returnQty: 20 }]).expect(201);
    expect(await fx.returnLines(received.body.materialReturnId)).toEqual([expect.objectContaining({ work_order_id: null, attribution_code: 'NONE_FINALIZED' })]);
    expect(await fx.attributedSum(a.workOrderId, lot.lotId)).toBe(0);
    // 귀속이 없어도 받은 양만큼만 받는다.
    expect((await fx.lookup(lot.lotNo).expect(400)).body.errors[0].code).toBe('NOTHING_TO_RETURN');
  });
});
