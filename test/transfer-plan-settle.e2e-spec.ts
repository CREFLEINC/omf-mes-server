/**
 * W/O 자재 이관 예정 확정(C안 · 사용자 결정 2026-12-10) — 보내는 W/O 의 「남은 자재」 [마침] · 받는 W/O 작업 시작 ·
 * 보내는 W/O 취소·최종 마감 · 받는 W/O 취소·마감이 살아 있는 예정을 닫는다. 닫은 뒤 받는 W/O 가 실제 이관만으로 모자라면 피킹을 다시 낸다.
 * 앞 W/O 가 진행 중이면 B 의 시작은 예정을 닫지 않고, B 의 시작을 취소하면 그 시작이 닫은 예정이 되살아난다(사용자 결정 2026-12-22).
 * 같은 라인 A(X 소요 20 · 봉지 50 하나) → B(예정 30 · 출고 없음).
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { Pda, Scene, WholeLotFixture } from './support/whole-lot-fixture';

const PREFIX = `WTPS${randomUUID().slice(0, 6)}`;
const UNDER = { remainderDispositionCode: 'WRITE_OFF', reasonCode: 'MATERIAL_SHORTAGE' };

describe('W/O 자재 이관 예정 확정 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: WholeLotFixture;
  let final: string;
  let canceller: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new WholeLotFixture(app, prisma, PREFIX);
    await fx.setup();
    final = await fx.account('F', ['W-02-05', 'W-02-05-FINAL']);
    canceller = await fx.account('C', ['W-02-06']);
  });

  afterAll(async () => {
    await app.close();
  });

  const day = (offset: number, hour: number) => {
    const date = new Date(`${fx.today}T00:00:00.000Z`);
    date.setUTCDate(date.getUTCDate() + offset);
    return new Date(date.getTime() + hour * 3_600_000).toISOString();
  };
  async function release(s: Scene, startAt: string) {
    const workOrderId = await fx.workOrder({ plantKey: 'P1', lineId: s.lineId, operation: 'X20', productionDate: fx.today });
    await prisma.work_order.update({ where: { work_order_id: workOrderId }, data: { planned_start_at: new Date(startAt) } });
    await fx.release(workOrderId).expect(200);
    return workOrderId;
  }
  /** 창고에 봉지 셋 — A 가 하나 집고, 다시 집을 봉지가 남는다. A → B 예정 30. */
  async function chain() {
    const s = await fx.scene();
    for (const created of ['2026-10-01', '2026-10-02', '2026-10-03']) await fx.lot(s.l1, 'X', 50, `${created}T00:00:00Z`);
    const a = await release(s, day(0, 1));
    const b = await release(s, day(0, 13));
    expect(await plan(b)).toMatchObject({ from: a, status: 'PLANNED', reason: null });
    expect(await bags(b)).toEqual([]);
    return { a, b };
  }
  async function plan(to: bigint) {
    const row = await prisma.work_order_transfer_plan.findFirstOrThrow({ where: { to_work_order_id: to } });
    return { from: row.from_work_order_id, status: row.status_code, reason: row.settle_reason_code, workerId: row.settled_worker_id };
  }
  async function bags(workOrderId: bigint) {
    const requestIds = (await fx.requests(workOrderId)).map((request) => request.material_issue_request_id);
    const orders = await prisma.picking_order.findMany({
      where: { source_document_type_code: 'MATERIAL_ISSUE_REQUEST', source_document_id: { in: requestIds }, status_code: { not: 'CANCELLED' } },
      orderBy: { picking_order_id: 'asc' },
      include: { picking_line: { orderBy: { line_no: 'asc' } } },
    });
    // 통째 지시서는 추천 줄이 없다(품목 단위 피킹 1단계) — 안 집은 열린 지시서는 «지금 완료하면 나갈 봉지»(완료 미리보기)로 센다.
    const result: number[][] = [];
    for (const order of orders) {
      if (order.picking_line.length > 0 || order.status_code !== 'REGISTERED') result.push(order.picking_line.map((line) => line.planned_qty.toNumber()));
      else result.push(((await fx.preview(Number(order.picking_order_id)).expect(200)).body.lots as { qty: number }[]).map((lot) => lot.qty));
    }
    return result;
  }
  /** W/O 공정에 매핑한 POP — 반납 가능·작업 시작 가능. */
  async function pop(workOrderId: bigint): Promise<Pda> {
    const terminal = await fx.terminal('POP');
    const { routing_operation: operation } = await prisma.work_order.findUniqueOrThrow({
      where: { work_order_id: workOrderId }, select: { routing_operation: { select: { process_id: true } } },
    });
    await prisma.terminal_process.create({ data: { terminal_id: terminal.terminalId, process_id: operation.process_id, can_return_material: true, can_start_work: true } });
    return terminal;
  }
  const settle = (workOrderId: bigint, caller: Pda | string, key = randomUUID()) => {
    const test = fx.http().post(`/api/production/work-orders/${workOrderId}/transfer-plans:settle`).set('Idempotency-Key', key);
    return (typeof caller === 'string' ? test.set('Cookie', caller) : test.set('Authorization', `Bearer ${caller.token}`).set('X-Worker-No', caller.workerNo)).send();
  };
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
  const version = async (workOrderId: bigint) => String((await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } })).version_no);
  const action = async (workOrderId: bigint, name: 'cancel' | 'close' | 'finalize', cookie: string, body: Record<string, unknown>) =>
    fx.http().post(`/api/production/work-orders/${workOrderId}:${name}`).set('Cookie', cookie).set('Idempotency-Key', randomUUID())
      .set('If-Match', await version(workOrderId)).send(body);

  it('[마침] — 넘긴 것이 없으면 예정을 닫고 B 가 창고에서 봉지를 집는다. 다시 불러도 닫은 것이 없다(빈 목록)', async () => {
    const { a, b } = await chain();
    const terminal = await pop(a);
    // 현장 반납 화면 권한만 있는 계정은 넘김과 같이 막힌다.
    await settle(a, await fx.account('R', ['P-02-16'])).expect(403);
    const key = randomUUID();
    const first = await settle(a, terminal, key).expect(200);
    expect(first.body.items).toEqual([expect.objectContaining({
      toWorkOrderId: Number(b), itemId: Number(fx.items.X), plannedQty: 30, transferredQty: 0, shortQty: 30,
    })]);
    expect(await plan(b)).toMatchObject({ status: 'SETTLED', reason: 'STEP_DONE', workerId: terminal.workerId });
    expect(await bags(b)).toEqual([[50]]);
    // 같은 키는 같은 응답 · 새 키는 닫을 것이 없다.
    expect((await settle(a, terminal, key).expect(200)).body).toEqual(first.body);
    expect((await settle(a, terminal).expect(200)).body.items).toEqual([]);
  });

  it('[마침] — 일부만 넘기면 모자란 양 때문에 B 가 다시 집는다 · 소요만큼 넘겼으면 집지 않는다', async () => {
    const short = await chain();
    await fx.http().post(`/api/production/work-orders/${short.a}/close-adjustments`).set('Cookie', final).set('Idempotency-Key', randomUUID())
      .send({ kind: 'TRANSFER', lotId: Number(await issue(short.a)), qty: 10, toWorkOrderId: Number(short.b) }).expect(201);
    const response = await settle(short.a, final).expect(200);
    expect(response.body.items).toEqual([expect.objectContaining({ plannedQty: 30, transferredQty: 10, shortQty: 20 })]);
    expect(await bags(short.b)).toEqual([[50]]);

    const enough = await chain();
    await fx.http().post(`/api/production/work-orders/${enough.a}/close-adjustments`).set('Cookie', final).set('Idempotency-Key', randomUUID())
      .send({ kind: 'TRANSFER', lotId: Number(await issue(enough.a)), qty: 20, toWorkOrderId: Number(enough.b) }).expect(201);
    expect((await settle(enough.a, final).expect(200)).body.items).toEqual([expect.objectContaining({ transferredQty: 20, shortQty: 10 })]);
    expect(await bags(enough.b)).toEqual([]);
  });

  it('A 출고 LOT 줄에 이관 예정(받을 W/O · LOT 에 나눈 예정 양)이 실리고, [마침] 뒤에는 빠진다', async () => {
    const { a, b } = await chain();
    const lotId = await issue(a);
    const lots = async () => (await fx.http().get(`/api/production/work-orders/${a}/issued-lots`).set('Cookie', final).expect(200)).body.items;
    const no = (await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: b } })).work_order_no;
    expect(await lots()).toEqual([expect.objectContaining({
      lotId: Number(lotId), transferPlan: { transferPlanId: expect.any(Number), toWorkOrderId: Number(b), toWorkOrderNo: no, plannedQty: 30 },
    })]);
    await settle(a, final).expect(200);
    expect((await lots())[0]).not.toHaveProperty('transferPlan');
  });

  /** W/O 공정 POP 으로 작업을 시작한다 — 취소는 같은 단말로 한다. */
  async function start(workOrderId: bigint) {
    const terminal = await pop(workOrderId);
    const call = (path: string) => fx.http().post(`/api/production/work-sessions${path}`).set('Authorization', `Bearer ${terminal.token}`)
      .set('X-Worker-No', terminal.workerNo).set('Idempotency-Key', randomUUID());
    const session = await call('').send({ workOrderId: Number(workOrderId), startedAt: new Date().toISOString() }).expect(201);
    return { terminal, cancel: () => call(`/${session.body.workSessionId}:cancel-start`).send() };
  }
  const setStatus = (workOrderId: bigint, status: string) => prisma.work_order.update({ where: { work_order_id: workOrderId }, data: { status_code: status } });

  it.each(['IN_PROGRESS', 'SUSPENDED'])('B 작업 시작 — A 가 %s 이면 예정을 닫지 않고 피킹도 내지 않는다 · A [마침] 이 닫고 모자란 양을 집는다', async (status) => {
    const { a, b } = await chain();
    await setStatus(a, status);
    await start(b);
    expect(await plan(b)).toMatchObject({ status: 'PLANNED', reason: null });
    expect(await bags(b)).toEqual([]);

    await fx.http().post(`/api/production/work-orders/${a}/close-adjustments`).set('Cookie', final).set('Idempotency-Key', randomUUID())
      .send({ kind: 'TRANSFER', lotId: Number(await issue(a)), qty: 10, toWorkOrderId: Number(b) }).expect(201);
    expect((await settle(a, final).expect(200)).body.items).toEqual([expect.objectContaining({ transferredQty: 10, shortQty: 20 })]);
    expect(await bags(b)).toEqual([[50]]);
  });

  it('B 작업 시작 — A 가 [마침] 없이 마감됐으면 예정을 닫고 모자란 양을 집는다', async () => {
    const { a, b } = await chain();
    await issue(a);
    await setStatus(a, 'IN_PROGRESS');
    await action(a, 'close', final, UNDER).then((response) => expect(response.status).toBe(200));
    expect(await plan(b)).toMatchObject({ status: 'PLANNED', reason: null });
    await start(b);
    expect(await plan(b)).toMatchObject({ status: 'SETTLED', reason: 'RECEIVER_STARTED' });
    expect(await bags(b)).toEqual([[50]]);
  });

  /** A 가 진행 중일 때 B 를 시작하고(예정 유지) A 가 받은 봉지 50 에서 실적으로 20 을 쓰고 `scrapped` 를 폐기한 뒤 마감한다. */
  async function closeAfterStart(scrapped: number) {
    const { a, b } = await chain();
    const lotId = await issue(a);
    await fx.result(a, 1);
    await start(b);
    expect(await plan(b)).toMatchObject({ status: 'PLANNED', reason: null });
    await adjust(a, { kind: 'SCRAP', lotId: Number(lotId), qty: scrapped, reason: '공정 중 오염' });
    expect(await plan(b)).toMatchObject({ status: 'PLANNED', reason: null });
    await action(a, 'close', final, {}).then((response) => expect(response.status).toBe(200));
    return { a, b, lotId };
  }
  const adjust = async (workOrderId: bigint, body: Record<string, unknown>) =>
    (await fx.http().post(`/api/production/work-orders/${workOrderId}/close-adjustments`).set('Cookie', final).set('Idempotency-Key', randomUUID())
      .send(body).expect(201)).body as { adjustmentId: number };

  it('A 마감 — B 가 이미 시작했어도 A 에 남은 자재가 없으면 예정을 닫고 B 가 모자란 양을 집는다(#537)', async () => {
    const { b } = await closeAfterStart(30);
    expect(await plan(b)).toMatchObject({ status: 'SETTLED', reason: 'STEP_DONE' });
    expect(await bags(b)).toEqual([[50]]);
  });

  it('A 마감 — 자재가 남았으면 예정을 그대로 두고 [마침] 이 닫는다(#537)', async () => {
    const { a, b } = await closeAfterStart(20);
    expect(await plan(b)).toMatchObject({ status: 'PLANNED', reason: null });
    expect(await bags(b)).toEqual([]);
    await settle(a, final).expect(200);
    expect(await plan(b)).toMatchObject({ status: 'SETTLED', reason: 'STEP_DONE' });
    expect(await bags(b)).toEqual([[50]]);
  });

  it.each(['SCRAP', 'FIELD_RETURN'])('A 마감 뒤 [마침] 없이 남은 자재를 다 없애면(%s) 그때 예정을 닫는다 · 일부만 없애면 그대로다(#537)', async (kind) => {
    const { a, b, lotId } = await closeAfterStart(20);
    const reason = kind === 'SCRAP' ? { reason: '공정 중 오염' } : {};
    await adjust(a, { kind, lotId: Number(lotId), qty: 4, ...reason });
    expect(await plan(b)).toMatchObject({ status: 'PLANNED', reason: null });
    expect(await bags(b)).toEqual([]);
    await adjust(a, { kind, lotId: Number(lotId), qty: 6, ...reason });
    expect(await plan(b)).toMatchObject({ status: 'SETTLED', reason: 'STEP_DONE' });
    expect(await bags(b)).toEqual([[50]]);
  });

  it('A 마감 뒤 반납 처리 없이 창고가 바로 반납 입고해도 예정을 닫는다(#537)', async () => {
    const { b, lotId } = await closeAfterStart(20);
    const returner = await fx.account('MR', ['P-01-03', 'M-01-15']);
    const response = await fx.http().post('/api/production/material-returns').set('Cookie', returner).set('Idempotency-Key', randomUUID())
      .send({ businessDate: fx.today, occurredAt: new Date().toISOString(), lines: [{ lotId: Number(lotId), returnQty: 10 }] });
    expect([response.status, response.body.errors]).toEqual([201, undefined]);
    expect(await plan(b)).toMatchObject({ status: 'SETTLED', reason: 'STEP_DONE' });
    expect(await bags(b)).toHaveLength(1);
  });

  it('A 마감 뒤 일부는 B 로 넘기고 나머지를 폐기하면 예정을 닫고 모자란 양만 집는다(#537)', async () => {
    const { a, b, lotId } = await closeAfterStart(20);
    await adjust(a, { kind: 'TRANSFER', lotId: Number(lotId), qty: 4, toWorkOrderId: Number(b) });
    expect(await plan(b)).toMatchObject({ status: 'PLANNED', reason: null });
    await adjust(a, { kind: 'SCRAP', lotId: Number(lotId), qty: 6, reason: '공정 중 오염' });
    expect(await plan(b)).toMatchObject({ status: 'SETTLED', reason: 'STEP_DONE' });
    expect(await bags(b)).toEqual([[50]]);
  });

  it('A 마감 뒤 폐기로 닫힌 예정 — 폐기를 취소하고 B 로 넘기면 B 의 피킹이 취소돼 두 번 나가지 않는다(#537)', async () => {
    const { a, b, lotId } = await closeAfterStart(1);
    const { adjustmentId } = await adjust(a, { kind: 'SCRAP', lotId: Number(lotId), qty: 29, reason: '공정 중 오염' });
    expect(await bags(b)).toEqual([[50]]);
    await fx.http().post(`/api/production/work-orders/${a}/close-adjustments/${adjustmentId}:cancel`).set('Cookie', final).set('Idempotency-Key', randomUUID()).send().expect(200);
    expect(await bags(b)).toEqual([[50]]);
    await adjust(a, { kind: 'TRANSFER', lotId: Number(lotId), qty: 29, toWorkOrderId: Number(b) });
    expect(await bags(b)).toEqual([]);
  });

  it('A 마감 뒤 마지막 두 봉지를 두 사람이 함께 폐기해도 예정이 닫힌다(#537)', async () => {
    const s = await fx.scene();
    for (const [index, qty] of [15, 15, 50].entries()) await fx.lot(s.l1, 'X', qty, `2026-10-0${index + 1}T00:00:00Z`);
    const a = await release(s, day(0, 1));
    const b = await release(s, day(0, 13));
    const [request] = await fx.requests(a);
    const [order] = await fx.pickings(request.material_issue_request_id);
    const id = Number(order.picking_order_id);
    const guided = (await fx.preview(id).expect(200)).body.lots as { lotId: number; lotNo: string }[];
    expect(guided).toHaveLength(2);
    for (const lot of guided) await fx.pickLot(id, lot.lotNo).expect(200);
    await fx.complete(id, { token: (await fx.preview(id).expect(200)).body.token }).expect(200);
    await fx.result(a, 1);
    await start(b);
    await action(a, 'close', final, {}).then((response) => expect(response.status).toBe(200));
    expect(await plan(b)).toMatchObject({ status: 'PLANNED', reason: null });
    await Promise.all(guided.map((lot) => adjust(a, { kind: 'SCRAP', lotId: lot.lotId, qty: 5, reason: '공정 중 오염' })));
    expect(await plan(b)).toMatchObject({ status: 'SETTLED', reason: 'STEP_DONE' });
    expect(await bags(b)).toEqual([[50]]);
  });

  it('B 시작 취소 — 그 시작이 닫은 예정을 되살리고 안 집은 피킹을 취소한다 · 다시 시작하면 다시 닫는다', async () => {
    const { b } = await chain();
    const { cancel } = await start(b);
    expect(await bags(b)).toEqual([[50]]);
    await cancel().then((response) => expect(response.status).toBeLessThan(300));
    expect(await plan(b)).toMatchObject({ status: 'PLANNED', reason: null, workerId: null });
    expect(await bags(b)).toEqual([]);
    const audit = await prisma.audit_event.findFirstOrThrow({ where: { target_type_code: 'WORK_ORDER', target_id: b }, orderBy: { audit_event_id: 'desc' } });
    expect(audit.after_value).toMatchObject({ detail: { reopenedTransferPlanIds: [expect.any(String)] } });

    await start(b);
    expect(await plan(b)).toMatchObject({ status: 'SETTLED', reason: 'RECEIVER_STARTED' });
    expect(await bags(b)).toEqual([[50]]);
  });

  it('B 시작 취소 — 시작 뒤 창고에서 집었거나 A 가 마감·취소됐으면 예정을 되살리지 않는다', async () => {
    const picked = await chain();
    const first = await start(picked.b);
    await issue(picked.b);
    await first.cancel().then((response) => expect(response.status).toBeLessThan(300));
    expect(await plan(picked.b)).toMatchObject({ status: 'SETTLED', reason: 'RECEIVER_STARTED' });

    for (const finish of ['close', 'cancel'] as const) {
      const { a, b } = await chain();
      const { cancel } = await start(b);
      if (finish === 'close') await setStatus(a, 'IN_PROGRESS');
      await action(a, finish, finish === 'close' ? final : canceller, finish === 'close' ? UNDER : { reasonCode: 'PLAN_CHANGE' })
        .then((response) => expect(response.status).toBe(200));
      await cancel().then((response) => expect(response.status).toBeLessThan(300));
      expect(await plan(b)).toMatchObject({ status: 'SETTLED', reason: 'RECEIVER_STARTED' });
      expect(await bags(b)).toEqual([[50]]);
    }
  });

  it('B 작업 시작 — [마침] 이 없어도 예정을 닫고 B 가 다시 집는다', async () => {
    const { b } = await chain();
    const { terminal } = await start(b);
    expect(await plan(b)).toMatchObject({ status: 'SETTLED', reason: 'RECEIVER_STARTED', workerId: terminal.workerId });
    expect(await bags(b)).toEqual([[50]]);
  });

  it('A 취소 · A 최종 마감 — 나가는 예정을 닫고 B 가 다시 집는다', async () => {
    const cancelled = await chain();
    await action(cancelled.a, 'cancel', canceller, { reasonCode: 'PLAN_CHANGE' }).then((response) => expect(response.status).toBe(200));
    expect(await plan(cancelled.b)).toMatchObject({ status: 'SETTLED', reason: 'SENDER_CANCELLED' });
    expect(await bags(cancelled.b)).toEqual([[50]]);

    const finalized = await chain();
    await prisma.work_order.update({ where: { work_order_id: finalized.a }, data: { status_code: 'IN_PROGRESS' } });
    await action(finalized.a, 'finalize', final, UNDER).then((response) => expect(response.status).toBe(200));
    expect(await plan(finalized.b)).toMatchObject({ status: 'SETTLED', reason: 'SENDER_FINALIZED' });
    expect(await bags(finalized.b)).toEqual([[50]]);
  });

  it('B 취소 · B 마감 — 들어오는 예정을 닫기만 한다', async () => {
    const cancelled = await chain();
    await action(cancelled.b, 'cancel', canceller, { reasonCode: 'PLAN_CHANGE' }).then((response) => expect(response.status).toBe(200));
    expect(await plan(cancelled.b)).toMatchObject({ status: 'SETTLED', reason: 'RECEIVER_CLOSED' });

    // 시작 뒤에 생긴 예정이 남은 채 마감하는 자리 — 진행 상태는 손으로 만든다(시작은 예정을 닫는다).
    const closed = await chain();
    await prisma.work_order.update({ where: { work_order_id: closed.b }, data: { status_code: 'IN_PROGRESS' } });
    await action(closed.b, 'close', final, UNDER).then((response) => expect(response.status).toBe(200));
    expect(await plan(closed.b)).toMatchObject({ status: 'SETTLED', reason: 'RECEIVER_CLOSED' });
    expect(await bags(closed.b)).toEqual([]);
  });
});
