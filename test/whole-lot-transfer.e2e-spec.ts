/**
 * W/O 자재 넘김 × 피킹 지시서(W/O 배포 자재 부족 개편 ⑥-4 · 사용자 결정 2026-12-10).
 *
 * 넘겨받은 만큼 받은 W/O 의 지시서가 맡는 양이 준다. 요청이 다 채워지면 아무것도 집지 않은 지시서는 취소되고,
 * 넘김을 취소하면 지시서가 다시 나온다. 이미 집은 지시서는 건드리지 않는다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { MaterialIssueReleaser } from '../src/core/material-issue/release-request';
import { localDate } from '../src/planning/production-plan/plan-window';
import { PrismaService } from '../src/prisma/prisma.service';
import { HANOI, WholeLotFixture } from './support/whole-lot-fixture';

const PREFIX = `WTP${randomUUID().slice(0, 6)}`;

describe('통째 지시서 — 넘겨받으면 맡는 양이 준다 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: WholeLotFixture;
  let final: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new WholeLotFixture(app, prisma, PREFIX);
    await fx.setup();
    final = await fx.account('F', ['W-02-05', 'W-02-05-FINAL']);
  });

  afterAll(async () => {
    await app.close();
  });

  /** 같은 라인의 두 W/O(X 50 씩) — 보내는 W/O 는 LOT 하나(50)를 통째로 출고받았고, 받는 W/O 는 지시서가 열려 있다. 창고에는 LOT 하나(`stock`)가 남아 있다. */
  async function pair(stock = 50) {
    const s = await fx.scene();
    const first = await fx.lot(s.l1, 'X', 50, '2026-10-01T00:00:00Z');
    const second = await fx.lot(s.l1, 'X', stock, '2026-10-02T00:00:00Z');
    const from = await fx.released(s.lineId, 'X50');
    await fx.pickLot(from.orderId, first.lotNo).expect(200);
    const preview = await fx.preview(from.orderId).expect(200);
    await fx.complete(from.orderId, { token: preview.body.token }).expect(200);
    const to = await fx.released(s.lineId, 'X50');
    return { from, to, sentLot: first, stockLot: second };
  }
  const adjustments = (workOrderId: bigint) =>
    fx.http().post(`/api/production/work-orders/${workOrderId}/close-adjustments`).set('Cookie', final).set('Idempotency-Key', randomUUID());
  const handOver = (from: bigint, to: bigint, lotId: bigint, qty: number) =>
    adjustments(from).send({ kind: 'TRANSFER', lotId: Number(lotId), qty, toWorkOrderId: Number(to) });
  const cancel = (workOrderId: bigint, adjustmentId: number) =>
    fx.http().post(`/api/production/work-orders/${workOrderId}/close-adjustments/${adjustmentId}:cancel`).set('Cookie', final).set('Idempotency-Key', randomUUID()).send();
  /** 그 요청의 지시서 상태(만든 순서)와 그 지시서가 맡는 X 의 양. */
  const orders = async (requestId: bigint) => (await fx.pickings(requestId)).sort((a, b) => (a.picking_order_id < b.picking_order_id ? -1 : 1));
  const statuses = async (requestId: bigint) => (await orders(requestId)).map((order) => order.status_code);
  const requested = async (orderId: bigint | number) => {
    const detail = await fx.detail(Number(orderId)).expect(200);
    return (detail.body.items as { itemId: number; requestedQty: number }[]).find((item) => item.itemId === Number(fx.items.X))?.requestedQty;
  };

  it('덜 채워졌으면 지시서는 남고 맡는 양만 준다(50 → 30) — 다 채워지면 아무것도 집지 않은 지시서는 취소되고, 넘김을 취소하면 지시서가 다시 나와 요청 전량을 맡는다', async () => {
    const { from, to, sentLot } = await pair();
    const requestId = to.request.material_issue_request_id;
    expect(await requested(to.orderId)).toBe(50);

    const part = await handOver(from.workOrderId, to.workOrderId, sentLot.lotId, 20).expect(201);
    expect(await statuses(requestId)).toEqual(['REGISTERED']);
    expect(await requested(to.orderId)).toBe(30);
    await cancel(from.workOrderId, part.body.adjustmentId).expect(200);
    // 열린 지시서가 그대로 남은 양을 맡는다 — 새 지시서를 내지 않는다.
    expect(await statuses(requestId)).toEqual(['REGISTERED']);
    expect(await requested(to.orderId)).toBe(50);

    const whole = await handOver(from.workOrderId, to.workOrderId, sentLot.lotId, 50).expect(201);
    expect(await statuses(requestId)).toEqual(['CANCELLED']);
    // 요청은 닫지 않는다 — 넘김을 취소하면 다시 창고에서 나가야 한다.
    expect((await fx.requests(to.workOrderId))[0]).toMatchObject({ status_code: 'REGISTERED', closed_at: null });

    await cancel(from.workOrderId, whole.body.adjustmentId).expect(200);
    expect(await statuses(requestId)).toEqual(['CANCELLED', 'REGISTERED']);
    expect(await requested((await orders(requestId))[1].picking_order_id)).toBe(50);
  });

  it('이미 집은 지시서는 요청이 다 채워져도 취소하지 않는다 — 30 을 집은 뒤 남은 20 을 넘겨받으면 집은 양은 그대로이고 맡는 양이 집은 양(30)이 된다', async () => {
    const { from, to, sentLot, stockLot } = await pair(30);
    await fx.pickLot(to.orderId, stockLot.lotNo).expect(200);

    await handOver(from.workOrderId, to.workOrderId, sentLot.lotId, 20).expect(201);

    expect(await statuses(to.request.material_issue_request_id)).toEqual(['REGISTERED']);
    expect((await fx.lines(to.orderId)).filter((line) => line.picked_qty.gt(0)).map((line) => line.picked_qty.toNumber())).toEqual([30]);
    expect(await requested(to.orderId)).toBe(30);
  });

  it('일부 출고한 뒤 나머지를 다 넘겨받으면 마감 전에도 「완료」로 보이고, 모자라거나 넘김을 취소하면 「진행 중」이다(#541)', async () => {
    const { from, to, sentLot, stockLot } = await pair(30);
    const requestId = Number(to.request.material_issue_request_id);
    /** 목록·상세의 표시 상태와, 그 상태로 거른 목록에 나오는지. */
    const shown = async () => {
      const get = (path: string) => fx.http().get(`/api/logistics/material-issue-requests${path}`).set('Cookie', final).expect(200);
      const ids = async (status: string) => ((await get(`?workOrderId=${to.workOrderId}&displayStatus=${status}`)).body.items as { materialIssueRequestId: number }[]).map((row) => row.materialIssueRequestId);
      const list = (await get(`?workOrderId=${to.workOrderId}`)).body.items[0].displayStatus;
      expect((await get(`/${requestId}`)).body.materialIssueRequest.displayStatus).toBe(list);
      expect([await ids('IN_PROGRESS'), await ids('DONE')]).toEqual(list === 'DONE' ? [[], [requestId]] : [[requestId], []]);
      return list as string;
    };
    await fx.pickLot(to.orderId, stockLot.lotNo).expect(200);
    const early = await handOver(from.workOrderId, to.workOrderId, sentLot.lotId, 20).expect(201);
    // 집었지만 아직 출고하지 않았다.
    expect(await shown()).toBe('IN_PROGRESS');
    await cancel(from.workOrderId, early.body.adjustmentId).expect(200);
    const preview = await fx.preview(to.orderId).expect(200);
    await fx.complete(to.orderId, { token: preview.body.token, confirmUnpicked: true }).expect(200);
    expect(await shown()).toBe('IN_PROGRESS');

    const part = await handOver(from.workOrderId, to.workOrderId, sentLot.lotId, 15).expect(201);
    expect(await shown()).toBe('IN_PROGRESS');
    await cancel(from.workOrderId, part.body.adjustmentId).expect(200);
    const rest = await handOver(from.workOrderId, to.workOrderId, sentLot.lotId, 20).expect(201);
    expect(await shown()).toBe('DONE');
    // 표시만이다 — 요청은 열려 있다.
    expect((await fx.requests(to.workOrderId))[0]).toMatchObject({ status_code: 'REGISTERED', closed_at: null });
    await cancel(from.workOrderId, rest.body.adjustmentId).expect(200);
    expect(await shown()).toBe('IN_PROGRESS');
  });

  it('대기 중에 넘겨받은 양은 배포 때 뺀다 — X 50 중 30 을 받았으면 남은 20 을 맡고 25 봉지 하나가 나갈 차례, 50 을 다 받았으면 지시서 없이 배포된다', async () => {
    const s = await fx.scene();
    /** 보내는 W/O — 창고에서 가장 오래된 LOT(100)을 통째로 출고받는다. */
    const sender = async (created: string) => {
      const lot = await fx.lot(s.l1, 'X', 100, created);
      const from = await fx.released(s.lineId, 'X50');
      await fx.pickLot(from.orderId, lot.lotNo).expect(200);
      const preview = await fx.preview(from.orderId).expect(200);
      await fx.complete(from.orderId, { token: preview.body.token }).expect(200);
      return { workOrderId: from.workOrderId, lot };
    };
    /** 받는 W/O — 생산일이 멀어 출고 요청이 대기로 남는다. */
    const later = localDate(new Date(Date.now() + 10 * 86_400_000), HANOI);
    const waiting = async () => {
      const workOrderId = await fx.workOrder({ plantKey: 'P1', lineId: s.lineId, operation: 'X50', productionDate: later });
      await fx.release(workOrderId).expect(200);
      const [request] = await fx.requests(workOrderId);
      expect(request.status_code).toBe('WAITING');
      return { workOrderId, requestId: request.material_issue_request_id };
    };
    const release = (requestId: bigint) =>
      prisma.$transaction((tx) => app.get(MaterialIssueReleaser).release(tx, requestId, `${PREFIX}-PK-${randomUUID().slice(0, 8)}`, null));

    const first = await sender('2026-10-01T00:00:00Z');
    await fx.lot(s.l1, 'X', 25, '2026-10-02T00:00:00Z');
    await fx.lot(s.l1, 'X', 25, '2026-10-03T00:00:00Z');
    const part = await waiting();
    await handOver(first.workOrderId, part.workOrderId, first.lot.lotId, 30).expect(201);
    expect(await release(part.requestId)).toBe(true);
    const [order] = await orders(part.requestId);
    // 지시서는 줄 없이 남은 20 만 맡고, 지금 완료하면 25 봉지 하나가 나간다.
    expect(await fx.lines(Number(order.picking_order_id))).toEqual([]);
    const preview = (await fx.preview(Number(order.picking_order_id)).expect(200)).body;
    expect([preview.items[0].requestedQty, preview.lots.map((lot: { qty: number }) => lot.qty)]).toEqual([20, [25]]);

    const second = await sender('2026-09-01T00:00:00Z');
    const whole = await waiting();
    await handOver(second.workOrderId, whole.workOrderId, second.lot.lotId, 50).expect(201);
    expect(await release(whole.requestId)).toBe(true);
    expect(await orders(whole.requestId)).toEqual([]);
    expect((await fx.requests(whole.workOrderId))[0]).toMatchObject({ status_code: 'REGISTERED', closed_at: null });
  });
});
