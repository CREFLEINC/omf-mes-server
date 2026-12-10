/**
 * W/O 자재 이관 예정(C안 · 사용자 결정 2026-12-10) — 받는 W/O 의 출고 예정·배포 피킹·보충 수요는 받을 이관 예정 몫
 * (예정 − 같은 두 W/O 의 실제 이관)을 뺀다. 예정을 만드는 쪽(출고 요청 배포)은 다음 PR 이라 여기서는 예정을 직접 넣는다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { plannedLines, plannedTransferQty, transferKey } from '../src/core/material-issue/planned-stock';
import { MaterialIssueReleaseRunner } from '../src/logistics/material-issue-request/material-issue-release.runner';
import { PrismaService } from '../src/prisma/prisma.service';
import { Scene, WholeLotFixture } from './support/whole-lot-fixture';

const PREFIX = `WTPL${randomUUID().slice(0, 6)}`;

describe('W/O 자재 이관 예정 — 받는 W/O 충당 (e2e)', () => {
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

  /** 라인 W/O — 계획 시작을 `startAt` 으로 두고 배포한다. 생산일이 오늘이면 출고 요청도 바로 배포된다. */
  async function release(s: Scene, operation: string, startAt: string, productionDate = fx.today) {
    const workOrderId = await fx.workOrder({ plantKey: 'P1', lineId: s.lineId, operation, productionDate });
    await prisma.work_order.update({ where: { work_order_id: workOrderId }, data: { planned_start_at: new Date(startAt) } });
    await fx.release(workOrderId).expect(200);
    return workOrderId;
  }
  /** 출고 요청이 대기로 남는 W/O — 출고 작업일은 계획 시작에서 나오므로 먼 날로 배포한 뒤 계획 시작만 `startAt` 으로 옮긴다. */
  async function releaseWaiting(s: Scene, operation: string, startAt: string) {
    const workOrderId = await release(s, operation, day(10, 0), day(10, 0).slice(0, 10));
    await prisma.work_order.update({ where: { work_order_id: workOrderId }, data: { planned_start_at: new Date(startAt) } });
    return workOrderId;
  }
  /** 그 W/O 의 (취소 안 된) 지시서마다 배정한 그 품목 봉지 크기 — 지시서 순. */
  async function bags(workOrderId: bigint, item: 'X' | 'Y' = 'X') {
    const requestIds = (await fx.requests(workOrderId)).map((request) => request.material_issue_request_id);
    const orders = await prisma.picking_order.findMany({
      where: { source_document_type_code: 'MATERIAL_ISSUE_REQUEST', source_document_id: { in: requestIds }, status_code: { not: 'CANCELLED' } },
      orderBy: { picking_order_id: 'asc' },
      include: { picking_line: { where: { lot: { item_id: fx.items[item] } }, orderBy: { line_no: 'asc' } } },
    });
    return orders.map((order) => order.picking_line.map((line) => line.planned_qty.toNumber())).filter((order) => order.length > 0);
  }
  /** 보내는 W/O 의 지시서를 집어 완료한다 — 그래야 실제 이관을 등록할 수 있다. */
  async function issue(workOrderId: bigint) {
    const [request] = await fx.requests(workOrderId);
    const [order] = await fx.pickings(request.material_issue_request_id);
    const lot = await prisma.lot.findUniqueOrThrow({ where: { lot_id: order.picking_line[0].lot_id } });
    await fx.pickLot(Number(order.picking_order_id), lot.lot_no).expect(200);
    const preview = await fx.preview(Number(order.picking_order_id)).expect(200);
    await fx.complete(Number(order.picking_order_id), { token: preview.body.token }).expect(200);
    return lot.lot_id;
  }
  const handOver = (from: bigint, to: bigint, lotId: bigint, qty: number) =>
    fx.http().post(`/api/production/work-orders/${from}/close-adjustments`).set('Cookie', final).set('Idempotency-Key', randomUUID())
      .send({ kind: 'TRANSFER', lotId: Number(lotId), qty, toWorkOrderId: Number(to) });
  const day = (offset: number, hour: number) => {
    const date = new Date(`${fx.today}T00:00:00.000Z`);
    date.setUTCDate(date.getUTCDate() + offset);
    return new Date(date.getTime() + hour * 3_600_000).toISOString();
  };

  it('받을 이관 예정 몫은 출고 예정과 배포 피킹에서 빠지고, 실제 이관이 등록되면 「예정 − 실제」로 준다 — 더해서 세지 않는다', async () => {
    const s = await fx.scene();
    for (const created of ['2026-10-01', '2026-10-02']) await fx.lot(s.l1, 'X', 50, `${created}T00:00:00Z`);
    const a = await release(s, 'X20', day(0, 1));
    const b = await releaseWaiting(s, 'X20', day(0, 13));
    const [requestB] = await fx.requests(b);
    await prisma.work_order_transfer_plan.create({
      data: { from_work_order_id: a, to_work_order_id: b, item_id: fx.items.X, uom_id: fx.ids.uom, planned_qty: 30, material_issue_request_id: requestB.material_issue_request_id },
    });
    const share = async () => (await prisma.$transaction((tx) => plannedTransferQty(tx, [b]))).get(transferKey(b, fx.items.X, fx.ids.uom))?.toNumber();
    const planned = async () => (await prisma.$transaction((tx) => plannedLines(tx, { itemIds: [fx.items.X] })))
      .find((line) => line.requestId === requestB.material_issue_request_id)?.plannedQty.toNumber();
    expect(await share()).toBe(30);
    expect(await planned()).toBe(0);

    // 대기 요청을 배포해도 창고에서 집을 것이 없다 — 지시서 없이 배포 상태가 된다.
    await prisma.material_issue_request.update({
      where: { material_issue_request_id: requestB.material_issue_request_id }, data: { issue_work_date: new Date(`${fx.today}T00:00:00.000Z`) },
    });
    await app.get(MaterialIssueReleaseRunner).releaseNow(fx.ids.p1, fx.today, new Date(), 1);
    expect(await bags(b)).toEqual([]);
    expect((await fx.requests(b))[0].status_code).toBe('REGISTERED');

    // 받은 20 과 남은 예정 몫 10 이 B 소요 20 을 채운다.
    await handOver(a, b, await issue(a), 20).expect(201);
    expect(await share()).toBe(10);
    expect(await planned()).toBe(0);

    // 확정된 예정은 세지 않는다 — 그 뒤로는 실제 이관만이다(확정하는 쪽은 다음 PR).
    await prisma.work_order_transfer_plan.updateMany({ where: { to_work_order_id: b }, data: { status_code: 'SETTLED', settled_at: new Date(), settle_reason_code: 'STEP_DONE' } });
    expect(await share()).toBeUndefined();
  });
});
