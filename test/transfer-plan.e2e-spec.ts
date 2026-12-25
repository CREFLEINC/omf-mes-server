/**
 * W/O 자재 이관 예정(C안 · 사용자 결정 2026-12-10) — 생산 창고 통째 W/O 출고 요청을 배포할 때 같은 라인 바로 앞 W/O 가 남길 양을
 * 이 W/O 몫으로 잡고, 받는 W/O 의 출고 예정·배포 피킹·보충 수요는 그 몫(예정 − 같은 두 W/O 의 실제 이관)을 뺀다.
 * X 소요 20 · 창고 봉지 50 이면 A 는 봉지 하나(30 남김) → B 는 출고 없음(10 남김) → C 는 봉지 하나.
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

describe('W/O 자재 이관 예정 — 같은 라인 연속 W/O 출고 (e2e)', () => {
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
    // 통째 지시서는 추천 줄이 없다(품목 단위 피킹 1단계) — 안 집은 열린 지시서는 «지금 완료하면 나갈 봉지»(완료 미리보기)로 센다.
    const result: number[][] = [];
    for (const order of orders) {
      if (order.picking_line.length > 0 || order.status_code !== 'REGISTERED') {
        result.push(order.picking_line.map((line) => line.planned_qty.toNumber()));
        continue;
      }
      const preview = (await fx.preview(Number(order.picking_order_id)).expect(200)).body as { lots: { itemId: number; qty: number }[] };
      result.push(preview.lots.filter((lot) => lot.itemId === Number(fx.items[item])).map((lot) => lot.qty));
    }
    return result.filter((order) => order.length > 0);
  }
  const plans = (workOrderIds: bigint[]) => prisma.work_order_transfer_plan.findMany({
    where: { to_work_order_id: { in: workOrderIds } }, orderBy: { work_order_transfer_plan_id: 'asc' },
    select: { from_work_order_id: true, to_work_order_id: true, item_id: true, planned_qty: true, status_code: true },
  }).then((rows) => rows.map((row) => [row.from_work_order_id, row.to_work_order_id, row.item_id, row.planned_qty.toNumber(), row.status_code]));
  /** 보내는 W/O 의 지시서를 집어 완료한다 — 그래야 실제 이관을 등록할 수 있다. */
  async function issue(workOrderId: bigint) {
    const [request] = await fx.requests(workOrderId);
    const [order] = await fx.pickings(request.material_issue_request_id);
    // 위치 안내가 가리키는 봉지(완료 미리보기의 첫 LOT)를 찍는다.
    const guided = (await fx.preview(Number(order.picking_order_id)).expect(200)).body.lots[0] as { lotId: number };
    const lot = await prisma.lot.findUniqueOrThrow({ where: { lot_id: BigInt(guided.lotId) } });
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

  it('주간 A · 야간 B · 다음 날 C(X 소요 20 · 봉지 50) — A 봉지 하나 · B 출고 없음(예정 30) · C 봉지 하나(예정 10). B 의 출고 예정은 0 이다', async () => {
    const s = await fx.scene();
    for (const [index, created] of ['2026-10-01', '2026-10-02', '2026-10-03'].entries()) await fx.lot(s.l1, 'X', 50, `${created}T0${index}:00:00Z`);
    const a = await release(s, 'X20', day(0, 1));
    const b = await release(s, 'X20', day(0, 13));
    const c = await release(s, 'X20', day(1, 1));

    expect(await bags(a)).toEqual([[50]]);
    expect(await bags(b)).toEqual([]);
    expect(await bags(c)).toEqual([[50]]);
    expect(await plans([b, c])).toEqual([[a, b, fx.items.X, 30, 'PLANNED'], [b, c, fx.items.X, 10, 'PLANNED']]);
    // B 요청은 배포됐고 창고에서 더 나갈 것이 없다 — 자동 보충 수요도 이 값을 쓴다.
    const [requestB] = await fx.requests(b);
    expect(requestB.status_code).toBe('REGISTERED');
    const lines = await prisma.$transaction((tx) => plannedLines(tx, { itemIds: [fx.items.X] }));
    expect(lines.find((line) => line.requestId === requestB.material_issue_request_id)?.plannedQty.toNumber()).toBe(0);
  });

  it('앞 W/O 배포 때 없던 봉지가 그 뒤 들어오면, 뒤 W/O 배포 때 «지금 완료하면 나갈 봉지»로 남길 양을 센다', async () => {
    const s = await fx.scene();
    const a = await release(s, 'X20', day(0, 1));
    // A 배포 때 생산 창고가 비었다 — A 는 아직 아무것도 안 집었다.
    await fx.lot(s.l1, 'X', 50, '2026-10-01T00:00:00Z');
    await fx.lot(s.l1, 'X', 50, '2026-10-02T00:00:00Z');
    const b = await release(s, 'X20', day(0, 13));
    expect(await plans([b])).toEqual([[a, b, fx.items.X, 30, 'PLANNED']]);
  });

  it('받을 이관 예정 몫은 출고 예정과 배포 피킹에서 빠지고, 실제 이관이 등록되면 「예정 − 실제」로 준다 — 더해서 세지 않는다', async () => {
    const s = await fx.scene();
    for (const created of ['2026-10-01', '2026-10-02']) await fx.lot(s.l1, 'X', 50, `${created}T00:00:00Z`);
    const a = await release(s, 'X20', day(0, 1));
    const b = await releaseWaiting(s, 'X20', day(0, 13));
    const [requestB] = await fx.requests(b);
    // 예정은 직접 넣는다 — 배포가 예정을 잡는 셈은 아래 시험들이 본다.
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

    // 확정된 예정은 세지 않는다 — 그 뒤로는 실제 이관만이다.
    await prisma.work_order_transfer_plan.updateMany({ where: { to_work_order_id: b }, data: { status_code: 'SETTLED', settled_at: new Date(), settle_reason_code: 'STEP_DONE' } });
    expect(await share()).toBeUndefined();
  });
  it('바로 앞 W/O 만 잇는다 — 사이 W/O 가 Y 를 쓰지 않으면 Y 는 끊기고(봉지 출고), 같은 라인이 아니면 잇지 않는다', async () => {
    const s = await fx.scene();
    for (let index = 0; index < 4; index += 1) {
      await fx.lot(s.l1, 'X', 50, `2026-10-0${index + 1}T00:00:00Z`);
      await fx.lot(s.l1, 'Y', 50, `2026-10-0${index + 1}T00:00:00Z`);
      await fx.lot(s.l1, 'Z', 50, `2026-10-0${index + 1}T00:00:00Z`);
    }
    const a = await release(s, 'XYZ', day(0, 1));
    const middle = await release(s, 'X20', day(0, 13));
    const c = await release(s, 'XYZ', day(1, 1));
    // A 의 X 30 남김 → 사이 W/O 출고 없음(10 남김) → C 는 X 예정 10. Y 는 사이 W/O 가 안 써서 C 가 봉지를 받는다.
    expect(await plans([middle, c])).toEqual([[a, middle, fx.items.X, 30, 'PLANNED'], [middle, c, fx.items.X, 10, 'PLANNED']]);
    expect(await bags(c, 'Y')).toEqual([[50]]);

    const other = await fx.scene();
    await fx.lot(other.l1, 'X', 50, '2026-10-01T00:00:00Z');
    const elsewhere = await release(other, 'X20', day(0, 14));
    expect(await plans([elsewhere])).toEqual([]);
  });

  it('0시 배포는 같은 출고 작업일 안에서 W/O 계획 시작 순이다 — 요청 번호가 뒤여도 앞 W/O 봉지가 먼저 배정돼 뒤 W/O 예정이 잡힌다', async () => {
    const s = await fx.scene();
    await fx.lot(s.l1, 'X', 50, '2026-10-01T00:00:00Z');
    await fx.lot(s.l1, 'X', 50, '2026-10-02T00:00:00Z');
    // 생산일이 멀어 둘 다 대기다. 뒤 W/O 를 먼저 배포해 요청 번호가 앞선다.
    const later = day(10, 0).slice(0, 10);
    const b = await release(s, 'X20', day(10, 13), later);
    const a = await release(s, 'X20', day(10, 1), later);
    const waiting = [...await fx.requests(b), ...await fx.requests(a)];
    expect(waiting.map((request) => request.status_code)).toEqual(['WAITING', 'WAITING']);
    await prisma.material_issue_request.updateMany({
      where: { material_issue_request_id: { in: waiting.map((request) => request.material_issue_request_id) } },
      data: { issue_work_date: new Date(`${fx.today}T00:00:00.000Z`) },
    });

    await app.get(MaterialIssueReleaseRunner).releaseNow(fx.ids.p1, fx.today, new Date(), 1);
    expect(await bags(a)).toEqual([[50]]);
    expect(await bags(b)).toEqual([]);
    expect(await plans([b])).toEqual([[a, b, fx.items.X, 30, 'PLANNED']]);
  });

  it('앞 W/O 요청이 대기면 봉지가 정해지지 않아 예정이 없고, 앞 W/O 가 이미 다른 W/O 로 넘긴 양은 남길 양에서 뺀다', async () => {
    const s = await fx.scene();
    for (const created of ['2026-10-01', '2026-10-02', '2026-10-03']) await fx.lot(s.l1, 'X', 50, `${created}T00:00:00Z`);
    const q = await releaseWaiting(s, 'X20', day(0, 0));
    const a = await release(s, 'X20', day(0, 1));
    expect(await plans([a])).toEqual([]);
    expect(await bags(a)).toEqual([[50]]);

    await handOver(a, q, await issue(a), 20).expect(201);
    // A 가 가질 양 50 − 넘긴 20 − 요청 20 = 10 만 B 몫이다. B 는 나머지 10 때문에 봉지 하나를 받는다.
    const b = await release(s, 'X20', day(0, 13));
    expect(await plans([b])).toEqual([[a, b, fx.items.X, 10, 'PLANNED']]);
    expect(await bags(b)).toEqual([[50]]);
  });

  it('앞 W/O 가 투입 스캔으로 다른 W/O 와 봉지를 맞바꿨어도 남길 양은 그대로다', async () => {
    const [s, other] = [await fx.scene(), await fx.scene()];
    const mine = await fx.lot(s.l1, 'X', 50, '2026-10-01T00:00:00Z');
    const theirs = await fx.lot(other.l1, 'X', 50, '2026-10-01T00:00:00Z');
    const [a, d] = [await release(s, 'X20', day(0, 1)), await release(other, 'X20', day(0, 1))];
    const worker = await prisma.worker.findFirstOrThrow();
    const scan = await prisma.material_consumption.create({ data: {
      consumption_no: `${PREFIX}-${randomUUID().slice(0, 8)}`, work_order_id: a, item_id: fx.items.X, lot_id: theirs.lotId, consumption_type_code: 'NORMAL', input_qty: 50,
      uom_id: fx.ids.uom, occurred_at: new Date(), status_code: 'RECORDED', idempotency_key: randomUUID(), worker_id: worker.worker_id,
    } });
    await prisma.work_order_close_adjustment.createMany({ data: ([[d, a, theirs.lotId], [a, d, mine.lotId]] as const).map(([from, to, lotId]) => ({
      work_order_id: from, to_work_order_id: to, kind_code: 'TRANSFER', item_id: fx.items.X, lot_id: lotId, qty: 50, uom_id: fx.ids.uom, reason_text: '투입 스캔으로 자동 교환',
      auto_consumption_id: scan.material_consumption_id, worker_id: worker.worker_id, terminal_kind_code: 'POP',
    })) });

    const b = await release(s, 'X20', day(0, 13));

    expect(await plans([b])).toEqual([[a, b, fx.items.X, 30, 'PLANNED']]);
  });

  it('앞 W/O 가 이미 작업지시 마감됐거나 받는 W/O 가 이미 작업을 시작했으면 예정을 잡지 않는다', async () => {
    const closed = await fx.scene();
    for (const created of ['2026-10-01', '2026-10-02']) await fx.lot(closed.l1, 'X', 50, `${created}T00:00:00Z`);
    const a = await release(closed, 'X20', day(0, 1));
    await prisma.work_order.update({ where: { work_order_id: a }, data: { status_code: 'CLOSED', closed_at: new Date() } });
    const b = await release(closed, 'X20', day(0, 13));
    expect(await plans([b])).toEqual([]);
    expect(await bags(b)).toEqual([[50]]);

    const started = await fx.scene();
    for (const created of ['2026-10-01', '2026-10-02']) await fx.lot(started.l1, 'X', 50, `${created}T00:00:00Z`);
    await release(started, 'X20', day(0, 1));
    const c = await releaseWaiting(started, 'X20', day(0, 13));
    await prisma.work_order.update({ where: { work_order_id: c }, data: { status_code: 'IN_PROGRESS' } });
    const [request] = await fx.requests(c);
    await prisma.material_issue_request.update({
      where: { material_issue_request_id: request.material_issue_request_id }, data: { issue_work_date: new Date(`${fx.today}T00:00:00.000Z`) },
    });
    await app.get(MaterialIssueReleaseRunner).releaseNow(fx.ids.p1, fx.today, new Date(), 1);
    expect(await plans([c])).toEqual([]);
    expect(await bags(c)).toEqual([[50]]);
  });

  it('A → C 예정이 있는데 사이에 B 를 끼워 넣으면 A 의 남길 양은 이미 C 몫이라 B 는 예정 없이 봉지를 받는다', async () => {
    const s = await fx.scene();
    for (const created of ['2026-10-01', '2026-10-02']) await fx.lot(s.l1, 'X', 50, `${created}T00:00:00Z`);
    const a = await release(s, 'X20', day(0, 1));
    const c = await release(s, 'X20', day(1, 1));
    const b = await release(s, 'X20', day(0, 13));
    expect(await plans([b, c])).toEqual([[a, c, fx.items.X, 30, 'PLANNED']]);
    expect(await bags(b)).toEqual([[50]]);
  });
});
