/**
 * W/O 자재 넘김(W/O 배포 자재 부족 개편 ⑥ · 사용자 결정 2026-12-10) — 라인에 남은 자재 LOT 을 같은 라인의 다음 W/O 로 넘긴다.
 * 품목 X(1공정 · 투입 스캔 사용 · BOM 자재 A 개당 1) — 실적 P1 100 · P2 100 이면 기대 A 200 이다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { plannedLines } from '../src/core/material-issue/planned-stock';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture, PopTerminal } from './support/final-close-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const CONTRACT = 'production-02생산실행.json';
const CREATE = 'POST /production/work-orders/{workOrderId}/close-adjustments';
const NOT_ISSUED = '투입할 수 없는 자재입니다 — 이 작업지시로 출고된 자재 LOT 이 아닙니다.';
const AT = (hour: number, minute = 0) => `2026-11-30T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.000Z`;

describe('W/O 자재 넘김 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'WMT6');
    await fx.setup();
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  /** X W/O — A-LOT 하나를 `issued` 만큼 출고·투입 스캔하고 실적 P1·P2 각 100. `close` 면 마감까지. */
  async function producedWorkOrder(issued: number, close: boolean) {
    const { workOrderId, slots } = await fx.released('x_10', 100, 2);
    const lot = await fx.issuedLot(workOrderId, issued, AT(0, 10));
    await fx.consume(workOrderId, lot, issued, AT(1)).expect(201);
    await fx.result(workOrderId, slots[0].lot_id, 100, AT(2)).expect(201);
    await fx.result(workOrderId, slots[1].lot_id, 100, AT(3)).expect(201);
    if (close) expect((await fx.close(workOrderId)).status).toBe(200);
    return { workOrderId, slots, lot };
  }
  /** 진행 중 X W/O 와 그 W/O 로 출고한 A-LOT. */
  async function openWorkOrder(issued: number) {
    const { workOrderId } = await fx.released('x_10', 100, 2);
    return { workOrderId, lot: await fx.issuedLot(workOrderId, issued, AT(0, 10)) };
  }
  const adjust = (workOrderId: bigint, body: Record<string, unknown>) =>
    fx.http().post(`/api/production/work-orders/${workOrderId}/close-adjustments`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).send(body);
  const transfer = (from: bigint, to: bigint, lot: { lotId: bigint }, qty: number) =>
    adjust(from, { kind: 'TRANSFER', lotId: Number(lot.lotId), qty, toWorkOrderId: Number(to) });
  const cancel = (workOrderId: bigint, id: number) =>
    fx.http().post(`/api/production/work-orders/${workOrderId}/close-adjustments/${id}:cancel`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).send();
  const popSend = (pop: PopTerminal, path: string, body?: Record<string, unknown>) =>
    fx.asPop(fx.http().post(`/api/production/work-orders/${path}`).set('Idempotency-Key', randomUUID()), pop).send(body);
  const lots = async (workOrderId: bigint) => {
    const response = await fx.http().get(`/api/production/work-orders/${workOrderId}/issued-lots`).set('Cookie', fx.cookie).expect(200);
    expect(contractValidator(CONTRACT, 'GET /production/work-orders/{workOrderId}/issued-lots')(response.body)).toBe(true);
    return response.body.items as Record<string, unknown>[];
  };
  const lotRow = async (workOrderId: bigint, lot: { lotId: bigint }) => (await lots(workOrderId)).find((row) => row.lotId === Number(lot.lotId));
  const material = async (workOrderId: bigint) => {
    const response = await fx.preview(workOrderId).expect(200);
    expect(contractValidator(CONTRACT, 'GET /production/work-orders/{workOrderId}/final-close-preview')(response.body)).toBe(true);
    return response.body as { blockers: string[]; materials: Record<string, unknown>[] };
  };
  const list = async (workOrderId: bigint) => {
    const response = await fx.http().get(`/api/production/work-orders/${workOrderId}/close-adjustments?kind=TRANSFER`).set('Cookie', fx.cookie).expect(200);
    expect(contractValidator(CONTRACT, 'GET /production/work-orders/{workOrderId}/close-adjustments')(response.body)).toBe(true);
    return response.body.items as Record<string, unknown>[];
  };
  const fieldError = (body: { errors: { field?: string; code: string; message: string }[] }) => [body.errors[0].field, body.errors[0].code];

  it('보낸 W/O(출고 220 · 기대 200)는 20 을 넘기면 대조가 맞고, 받은 W/O(출고 180 · 기대 200)는 받은 20 으로 맞는다 — 목록은 양쪽에 나오고 최종 마감 계보는 보낸 쪽 200 · 받은 쪽 180 + 20', async () => {
    // 보내는 W/O 는 마감 뒤에도 넘긴다. 받는 W/O 는 진행 중이어야 한다.
    const a = await producedWorkOrder(220, true);
    const b = await producedWorkOrder(180, false);
    expect((await material(a.workOrderId)).materials[0]).toMatchObject({ actualQty: 220, diffQty: 20, judgement: 'SURPLUS' });

    const created = await transfer(a.workOrderId, b.workOrderId, a.lot, 20).expect(201);
    expect(contractValidator(CONTRACT, CREATE, 201)(created.body)).toBe(true);
    const numbers = new Map((await prisma.work_order.findMany({ where: { work_order_id: { in: [a.workOrderId, b.workOrderId] } } })).map((row) => [row.work_order_id, row.work_order_no]));
    const row = {
      kind: 'TRANSFER', workOrderId: Number(a.workOrderId), workOrderNo: numbers.get(a.workOrderId), toWorkOrderId: Number(b.workOrderId),
      toWorkOrderNo: numbers.get(b.workOrderId), lotId: Number(a.lot.lotId), qty: 20, uomCode: 'EA',
    };
    expect(created.body).toMatchObject(row);
    // 재고는 움직이지 않는다 — 원장이 없다.
    expect(await prisma.work_order_close_adjustment.findUniqueOrThrow({ where: { work_order_close_adjustment_id: BigInt(created.body.adjustmentId) } }))
      .toMatchObject({ inventory_transaction_id: null, stock_posted: null });
    // 보낸 것과 받은 것이 같은 줄이다 — 받은 쪽은 toWorkOrderId 가 조회한 W/O 다.
    expect(await list(a.workOrderId)).toEqual([expect.objectContaining(row)]);
    expect(await list(b.workOrderId)).toEqual([expect.objectContaining(row)]);

    expect(await material(a.workOrderId)).toMatchObject({
      blockers: [], materials: [{ issuedQty: 220, transferredInQty: 0, transferredOutQty: 20, actualQty: 200, diffQty: 0, judgement: 'MATCH' }],
    });
    expect(await lotRow(a.workOrderId, a.lot)).toMatchObject({ issuedQty: 220, transferredInQty: 0, transferredOutQty: 20, remainingQty: 200 });
    // 받은 LOT 은 출고 없이 줄이 서고(맨 위 — 가장 늦게 들어왔다), 스캔 전이라 투입 확인 대상이다.
    const received = await lots(b.workOrderId);
    expect(received.map((lot) => lot.lotId)).toEqual([Number(a.lot.lotId), Number(b.lot.lotId)]);
    expect(received[0]).toMatchObject({ issuedQty: 0, transferredInQty: 20, transferredOutQty: 0, remainingQty: 20, inputState: 'NONE', inputRequired: true });
    expect(received[0].lastIssuedAt).toEqual(expect.any(String));

    expect((await fx.close(b.workOrderId)).status).toBe(200);
    expect(await material(b.workOrderId)).toMatchObject({
      blockers: ['INPUT_UNCONFIRMED'], materials: [{ issuedQty: 180, transferredInQty: 20, transferredOutQty: 0, actualQty: 200, diffQty: 0, judgement: 'MATCH' }],
    });
    expect((await fx.finalize(a.workOrderId)).status).toBe(200);
    expect(await fx.matches(a.workOrderId)).toEqual([
      [a.slots[0].lot_id, a.lot.lotId, 100, 'FINAL_CLOSE_ISSUE_ORDER'],
      [a.slots[1].lot_id, a.lot.lotId, 100, 'FINAL_CLOSE_ISSUE_ORDER'],
    ]);
    // 받은 LOT 에도 투입 확인을 등록할 수 있다(받은 LOT 투입 스캔은 뒤 PR 이 연다).
    await adjust(b.workOrderId, { kind: 'INPUT_CONFIRM', lotId: Number(a.lot.lotId), reason: '넘겨받아 투입' }).expect(201);
    expect((await fx.finalize(b.workOrderId)).status).toBe(200);
    expect(await fx.matches(b.workOrderId)).toEqual([
      [b.slots[0].lot_id, b.lot.lotId, 100, 'FINAL_CLOSE_ISSUE_ORDER'],
      [b.slots[1].lot_id, a.lot.lotId, 20, 'FINAL_CLOSE_ISSUE_ORDER'],
      [b.slots[1].lot_id, b.lot.lotId, 80, 'FINAL_CLOSE_ISSUE_ORDER'],
    ]);
  });

  it('LOT 하나는 한 곳으로만 — 살아 있는 넘김이 있으면 409 ALREADY_TRANSFERRED, 남은 양을 넘으면 409 QTY_EXCEEDED(가능 양), 취소하면 셈에서 빠지고 다시 넘길 수 있다', async () => {
    const a = await openWorkOrder(50);
    const b = await openWorkOrder(10);
    const c = await openWorkOrder(10);
    const over = await transfer(a.workOrderId, b.workOrderId, a.lot, 51).expect(409);
    expect(contractValidator(CONTRACT, CREATE, 409)(over.body)).toBe(true);
    expect([over.body.code, over.body.message, over.body.meta]).toEqual(['QTY_EXCEEDED', '남은 양보다 많이 이관할 수 없습니다 (가능 50)', { availableQty: 50 }]);

    const first = await transfer(a.workOrderId, b.workOrderId, a.lot, 20).expect(201);
    const again = await transfer(a.workOrderId, c.workOrderId, a.lot, 5).expect(409);
    expect(contractValidator(CONTRACT, CREATE, 409)(again.body)).toBe(true);
    expect(again.body.code).toBe('ALREADY_TRANSFERRED');

    const cancelled = await cancel(a.workOrderId, first.body.adjustmentId).expect(200);
    expect(cancelled.body.cancelledAt).toEqual(expect.any(String));
    expect(await lotRow(a.workOrderId, a.lot)).toMatchObject({ transferredOutQty: 0, remainingQty: 50 });
    expect(await lotRow(b.workOrderId, a.lot)).toBeUndefined();
    await transfer(a.workOrderId, c.workOrderId, a.lot, 30).expect(201);
    expect(await lotRow(c.workOrderId, a.lot)).toMatchObject({ transferredInQty: 30, remainingQty: 30 });
  });

  it('받는 W/O 는 같은 라인 · 배포됨 · 최종 마감 전 · 자재 명세에 그 품목이 있어야 한다 — 아니면 400 field toWorkOrderId. 넘김은 받는 W/O 가 필수이고 다른 종류에는 보낼 수 없다', async () => {
    const a = await openWorkOrder(50);
    const b = await openWorkOrder(10);
    const body = (to: bigint) => ({ kind: 'TRANSFER', lotId: Number(a.lot.lotId), qty: 5, toWorkOrderId: Number(to) });
    const rejected = async (to: bigint) => {
      const response = await adjust(a.workOrderId, body(to)).expect(400);
      expect(contractValidator(CONTRACT, CREATE, 400)(response.body)).toBe(true);
      return [...fieldError(response.body), response.body.errors[0].message];
    };

    expect(fieldError((await adjust(a.workOrderId, { kind: 'TRANSFER', lotId: Number(a.lot.lotId), qty: 5 }).expect(400)).body)).toEqual(['toWorkOrderId', 'INVALID']);
    expect(fieldError((await adjust(a.workOrderId, { kind: 'FIELD_RETURN', lotId: Number(a.lot.lotId), qty: 5, toWorkOrderId: Number(b.workOrderId) }).expect(400)).body))
      .toEqual(['toWorkOrderId', 'INVALID']);
    expect(await rejected(a.workOrderId)).toEqual(['toWorkOrderId', 'INVALID', '같은 작업지시로는 이관할 수 없습니다']);
    expect(await rejected(999_999_999n)).toEqual(['toWorkOrderId', 'INVALID', '없는 MES W/O 입니다.']);
    // 배포 전(편성) W/O 는 받지 않는다.
    expect(await rejected(await fx.wip.plannedWorkOrder('x_10', 100))).toEqual(['toWorkOrderId', 'INVALID', '배포된 작업지시로만 이관할 수 있습니다(배포 · 진행 · 중단)']);
    // 자재 명세에 A 가 없는 W/O(품목 Q 는 B 만 쓴다).
    const q = await fx.released('q_10', 100, 2);
    expect(await rejected(q.workOrderId)).toEqual(['toWorkOrderId', 'INVALID', '받는 작업지시의 자재 명세에 없는 품목입니다']);
    // 다른 라인(라인이 빈 W/O 도 같다).
    const elsewhere = await openWorkOrder(10);
    await prisma.work_order.update({ where: { work_order_id: elsewhere.workOrderId }, data: { production_line_id: null } });
    expect(await rejected(elsewhere.workOrderId)).toEqual(['toWorkOrderId', 'INVALID', '같은 라인의 작업지시로만 이관할 수 있습니다']);
    // 받는 W/O 가 최종 마감됐다.
    const done = await openWorkOrder(10);
    await fx.markFinalized(done.workOrderId);
    expect(await rejected(done.workOrderId)).toEqual(['toWorkOrderId', 'STATE_LOCKED', '받는 작업지시가 최종 마감돼 이관할 수 없습니다']);
    // 이 W/O 가 가진 LOT 이 아니다.
    const foreign = await adjust(a.workOrderId, { ...body(b.workOrderId), lotId: Number(b.lot.lotId) }).expect(400);
    expect(fieldError(foreign.body)).toEqual(['lotId', 'INVALID']);
    expect(await lotRow(a.workOrderId, a.lot)).toMatchObject({ transferredOutQty: 0, remainingQty: 50 });
  });

  it('받은 W/O 가 그 LOT 을 건드리면 넘김을 취소할 수 없다(409 TRANSFER_IN_USE) — 받은 LOT 은 다시 현장 반납·넘김할 수 있고, 건드린 것을 취소하면 넘김도 취소된다', async () => {
    const a = await openWorkOrder(50);
    const b = await openWorkOrder(10);
    const c = await openWorkOrder(10);
    const sent = await transfer(a.workOrderId, b.workOrderId, a.lot, 30).expect(201);
    // 받은 W/O 가 받은 LOT 에서 5 를 현장 반납하고 나머지를 다음 W/O 로 넘긴다.
    const returned = await adjust(b.workOrderId, { kind: 'FIELD_RETURN', lotId: Number(a.lot.lotId), qty: 5 }).expect(201);
    expect(await lotRow(b.workOrderId, a.lot)).toMatchObject({ transferredInQty: 30, fieldReturnQty: 5, remainingQty: 25 });
    expect((await transfer(b.workOrderId, c.workOrderId, a.lot, 26).expect(409)).body.meta).toEqual({ availableQty: 25 });
    const onward = await transfer(b.workOrderId, c.workOrderId, a.lot, 25).expect(201);
    expect(await lotRow(b.workOrderId, a.lot)).toMatchObject({ transferredInQty: 30, transferredOutQty: 25, remainingQty: 0 });
    expect(await lotRow(c.workOrderId, a.lot)).toMatchObject({ transferredInQty: 25, remainingQty: 25 });

    const inUse = await cancel(a.workOrderId, sent.body.adjustmentId).expect(409);
    expect(contractValidator(CONTRACT, 'POST /production/work-orders/{workOrderId}/close-adjustments/{adjustmentId}:cancel', 409)(inUse.body)).toBe(true);
    expect(inUse.body.code).toBe('TRANSFER_IN_USE');
    await cancel(b.workOrderId, onward.body.adjustmentId).expect(200);
    expect((await cancel(a.workOrderId, sent.body.adjustmentId).expect(409)).body.code).toBe('TRANSFER_IN_USE');
    await cancel(b.workOrderId, returned.body.adjustmentId).expect(200);
    await cancel(a.workOrderId, sent.body.adjustmentId).expect(200);
    expect(await lotRow(a.workOrderId, a.lot)).toMatchObject({ transferredOutQty: 0, remainingQty: 50 });
  });

  it('넘겨받은 LOT 은 받은 W/O 가 투입 스캔한다 — 받지 않은 W/O 와 넘김이 취소된 W/O 는 400 「출고된 자재 LOT 아님」, 투입한 뒤에는 넘김을 취소할 수 없다', async () => {
    const a = await openWorkOrder(50);
    const b = await openWorkOrder(10);
    const c = await openWorkOrder(10);
    // 출고를 심지 않는 투입 — 받은 넘김만으로 받는지 본다.
    const scan = (workOrderId: bigint, qty: number) => fx.wip.consumeOnly(workOrderId, a.lot, qty, AT(4));
    const refused = async (workOrderId: bigint) => {
      const response = await scan(workOrderId, 5).expect(400);
      expect(response.body.errors).toEqual([expect.objectContaining({ field: 'lotId', code: 'INVALID', message: NOT_ISSUED })]);
    };
    await refused(b.workOrderId);
    const sent = await transfer(a.workOrderId, b.workOrderId, a.lot, 30).expect(201);
    await refused(c.workOrderId);
    await cancel(a.workOrderId, sent.body.adjustmentId).expect(200);
    await refused(b.workOrderId);

    const again = await transfer(a.workOrderId, b.workOrderId, a.lot, 30).expect(201);
    await scan(b.workOrderId, 30).expect(201);
    expect(await lotRow(b.workOrderId, a.lot)).toMatchObject({ issuedQty: 0, transferredInQty: 30, inputState: 'SCANNED' });
    expect((await cancel(a.workOrderId, again.body.adjustmentId).expect(409)).body.code).toBe('TRANSFER_IN_USE');
  });

  it('보내는 W/O 나 받은 W/O 가 최종 마감되면 넘김도 취소도 400 STATE_LOCKED', async () => {
    const a = await openWorkOrder(50);
    const b = await openWorkOrder(10);
    const sent = await transfer(a.workOrderId, b.workOrderId, a.lot, 30).expect(201);
    await fx.markFinalized(b.workOrderId);
    expect(fieldError((await cancel(a.workOrderId, sent.body.adjustmentId).expect(400)).body)).toEqual(['workOrderId', 'STATE_LOCKED']);

    const c = await openWorkOrder(50);
    await fx.markFinalized(c.workOrderId);
    const d = await openWorkOrder(10);
    expect(fieldError((await transfer(c.workOrderId, d.workOrderId, c.lot, 5).expect(400)).body)).toEqual(['workOrderId', 'STATE_LOCKED']);
  });

  it('「반납 가능」 POP 은 넘김을 등록하고 자기 단말 것만 취소한다 · 「반납 가능」 없는 POP 은 403 · 최종 마감 권한 없는 계정은 403', async () => {
    const a = await openWorkOrder(50);
    const b = await openWorkOrder(10);
    const body = { kind: 'TRANSFER', lotId: Number(a.lot.lotId), qty: 20, toWorkOrderId: Number(b.workOrderId) };
    const pop = await fx.pop(`T-${fx.wip.next()}`, { can_return_material: true });
    const other = await fx.pop(`T-${fx.wip.next()}`, { can_return_material: true });
    const input = await fx.pop(`T-${fx.wip.next()}`, { can_input_material: true });

    await popSend(input, `${a.workOrderId}/close-adjustments`, body).expect(403);
    const plain = await fx.http().post(`/api/production/work-orders/${a.workOrderId}/close-adjustments`).set('Cookie', fx.plainCookie).set('Idempotency-Key', randomUUID()).send(body);
    expect(plain.status).toBe(403);

    const created = await popSend(pop, `${a.workOrderId}/close-adjustments`, body).expect(201);
    expect(contractValidator(CONTRACT, CREATE, 201)(created.body)).toBe(true);
    expect(created.body).toMatchObject({ kind: 'TRANSFER', toWorkOrderId: Number(b.workOrderId), terminalKindCode: 'POP', workerName: expect.any(String) });
    // 「반납 가능」 단말은 미착수 W/O 의 넘김 목록도 읽는다(보낸 쪽 · 받은 쪽) — 화면을 다시 열어도 자기 넘김을 찾아 취소한다.
    const listed = (workOrderId: bigint, terminal: PopTerminal, flags = '') =>
      fx.asPop(fx.http().get(`/api/production/work-orders/${workOrderId}/close-adjustments?kind=TRANSFER${flags}`), terminal);
    await prisma.work_order.update({ where: { work_order_id: a.workOrderId }, data: { status_code: 'RELEASED' } });
    for (const workOrderId of [a.workOrderId, b.workOrderId]) {
      expect((await listed(workOrderId, pop).expect(200)).body.items.map((row: { adjustmentId: number }) => row.adjustmentId)).toEqual([created.body.adjustmentId]);
    }
    await listed(a.workOrderId, pop, '&workHistory=true').expect(200);
    await listed(a.workOrderId, input).expect(401);
    await listed(a.workOrderId, input, '&workHistory=true').expect(401);
    await popSend(other, `${a.workOrderId}/close-adjustments/${created.body.adjustmentId}:cancel`).expect(403);
    await popSend(pop, `${a.workOrderId}/close-adjustments/${created.body.adjustmentId}:cancel`).expect(200);
    expect(await lotRow(b.workOrderId, a.lot)).toBeUndefined();
  });

  it('받을 수 있는 W/O 조회 — 등록이 받는 W/O 만(같은 라인 · 배포됨 · 최종 마감 전 · 자재 명세에 그 품목) 계획 시작 순으로, 남는 양(surplusQty)과 요청·아직 집지 않은 양을 함께 낸다', async () => {
    const a = await producedWorkOrder(220, true);
    const b = await openWorkOrder(10);
    const c = await openWorkOrder(10);
    // 배포가 세운 요청 200(아직 안 집음)에 출고한 10 이 더해진다. c 는 아직 집지 않은 요청 100 이 더 있다.
    const uomId = (await prisma.lot.findUniqueOrThrow({ where: { lot_id: a.lot.lotId } })).uom_id;
    await prisma.material_issue_request.create({ data: {
      issue_request_no: `WMT6-${fx.run}-OPEN-${fx.wip.next()}`, work_order_id: c.workOrderId, status_code: 'REGISTERED', request_type_code: 'WORK_ORDER', source_warehouse_id: fx.ids.g,
      material_issue_request_line: { create: [{ line_no: 1, item_id: a.lot.itemId, requested_qty: 100, uom_id: uomId }] },
    } });
    const planned = await fx.wip.plannedWorkOrder('x_10', 100);
    const q = await fx.released('q_10', 100, 2);
    const elsewhere = await openWorkOrder(10);
    await prisma.work_order.update({ where: { work_order_id: elsewhere.workOrderId }, data: { production_line_id: null } });
    const done = await openWorkOrder(10);
    await fx.markFinalized(done.workOrderId);
    const path = (workOrderId: bigint, lotId: bigint) => `/api/production/work-orders/${workOrderId}/transfer-targets?lotId=${lotId}`;

    const response = await fx.http().get(path(a.workOrderId, a.lot.lotId)).set('Cookie', fx.cookie).expect(200);
    expect(contractValidator(CONTRACT, 'GET /production/work-orders/{workOrderId}/transfer-targets')(response.body)).toBe(true);
    // a 는 220 을 받아 200 을 썼다 — 계산상 20 이 남는다.
    expect([response.body.surplusQty, response.body.uomCode]).toEqual([20, 'EA']);
    const items = response.body.items as { workOrderId: number; statusCode: string; plannedStartAt: string | null; requiredQty: number; unpickedQty: number }[];
    const ids = items.map((item) => item.workOrderId);
    expect(ids).toEqual(expect.arrayContaining([Number(b.workOrderId), Number(c.workOrderId)]));
    for (const excluded of [a.workOrderId, planned, q.workOrderId, elsewhere.workOrderId, done.workOrderId]) expect(ids).not.toContain(Number(excluded));
    expect(items.find((item) => item.workOrderId === Number(b.workOrderId))).toMatchObject({ statusCode: 'IN_PROGRESS', requiredQty: 210, unpickedQty: 200 });
    expect(items.find((item) => item.workOrderId === Number(c.workOrderId))).toMatchObject({ requiredQty: 310, unpickedQty: 300 });
    const starts = items.map((item) => (item.plannedStartAt === null ? Infinity : Date.parse(item.plannedStartAt)));
    expect(starts).toEqual([...starts].sort((x, y) => x - y));
    // 목록에 나온 W/O 는 등록도 받는다.
    await transfer(a.workOrderId, BigInt(ids[0]), a.lot, 20).expect(201);

    // 이 W/O 가 가진 LOT 이 아니면 400, lotId 가 없어도 400.
    expect(fieldError((await fx.http().get(path(a.workOrderId, b.lot.lotId)).set('Cookie', fx.cookie).expect(400)).body)).toEqual(['lotId', 'INVALID']);
    await fx.http().get(`/api/production/work-orders/${a.workOrderId}/transfer-targets`).set('Cookie', fx.cookie).expect(400);
    // 라인이 없는 W/O 는 보낼 곳이 없다.
    expect((await fx.http().get(path(elsewhere.workOrderId, elsewhere.lot.lotId)).set('Cookie', fx.cookie).expect(200)).body.items).toEqual([]);
    // POP 은 「반납 가능」 단말만 읽는다.
    const pop = await fx.pop(`T-${fx.wip.next()}`, { can_return_material: true });
    const input = await fx.pop(`T-${fx.wip.next()}`, { can_input_material: true });
    await fx.asPop(fx.http().get(path(a.workOrderId, a.lot.lotId)), pop).expect(200);
    await fx.asPop(fx.http().get(path(a.workOrderId, a.lot.lotId)), input).expect(403);
  });

  it('출고 LOT 줄의 남는 양(leftoverQty) — 스캔 안 한 LOT 이 통째로 먼저, 나머지는 마지막에 스캔한 LOT · 품목 합은 transfer-targets 의 surplusQty', async () => {
    // 기대 A 200 · 가진 양 120 + 120 + 50 = 290 → 남는 90.
    const { workOrderId, slots } = await fx.released('x_10', 100, 2);
    const first = await fx.issuedLot(workOrderId, 120, AT(0, 10));
    const second = await fx.issuedLot(workOrderId, 120, AT(0, 20));
    const sealed = await fx.issuedLot(workOrderId, 50, AT(0, 30));
    // first 는 처음과 마지막에 두 번 찍었다 — 마지막 투입이 가장 늦은 LOT 이다.
    await fx.consume(workOrderId, first, 60, AT(1)).expect(201);
    await fx.consume(workOrderId, second, 120, AT(1, 30)).expect(201);
    await fx.consume(workOrderId, first, 60, AT(1, 45)).expect(201);
    await fx.result(workOrderId, slots[0].lot_id, 100, AT(2)).expect(201);
    await fx.result(workOrderId, slots[1].lot_id, 100, AT(3)).expect(201);
    expect((await fx.close(workOrderId)).status).toBe(200);

    const leftover = new Map((await lots(workOrderId)).map((row) => [row.lotId, row.leftoverQty]));
    expect([first, second, sealed].map((lot) => leftover.get(Number(lot.lotId)))).toEqual([40, 0, 50]);
    const targets = await fx.http().get(`/api/production/work-orders/${workOrderId}/transfer-targets?lotId=${sealed.lotId}`).set('Cookie', fx.cookie).expect(200);
    expect(targets.body.surplusQty).toBe(90);
    // 마감했지만 정산 전 W/O 도 「반납 가능」 POP 이 읽는다.
    const pop = await fx.pop(`T-${fx.wip.next()}`, { can_return_material: true });
    const popRows = (await fx.asPop(fx.http().get(`/api/production/work-orders/${workOrderId}/issued-lots`), pop).expect(200)).body.items as { lotId: number; leftoverQty: number }[];
    expect(popRows.find((row) => row.lotId === Number(sealed.lotId))?.leftoverQty).toBe(50);
  });

  it('받은 넘김만큼 받은 W/O 출고 요청의 예정(요청 − 집은 양)이 준다 — 요청 수량은 그대로이고 줄에 transferredInQty 가 실리며, 넘치는 넘김은 예정을 0 아래로 내리지 않고, 넘김을 취소하면 되돌아온다', async () => {
    const a = await openWorkOrder(300);
    const b = await openWorkOrder(10);
    const targetOf = async () => {
      const response = await fx.http().get(`/api/production/work-orders/${a.workOrderId}/transfer-targets?lotId=${a.lot.lotId}`).set('Cookie', fx.cookie).expect(200);
      const row = (response.body.items as { workOrderId: number; requiredQty: number; unpickedQty: number }[]).find((item) => item.workOrderId === Number(b.workOrderId));
      return [row?.requiredQty, row?.unpickedQty];
    };
    /** 배포가 세운 요청(200 · 아직 안 집음)의 그 품목 줄 — [요청, 받은 넘김]과 출고 예정 재고가 세는 예정. */
    const openLine = async () => {
      const list = await fx.http().get('/api/logistics/material-issue-requests').query({ workOrderId: Number(b.workOrderId), size: 50 }).set('Cookie', fx.cookie).expect(200);
      expect(contractValidator('logistics-01자재창고.json', 'GET /logistics/material-issue-requests')(list.body)).toBe(true);
      const ids = (list.body.items as { materialIssueRequestId: number }[]).map((item) => item.materialIssueRequestId);
      const details = await Promise.all(ids.map((id) => fx.http().get(`/api/logistics/material-issue-requests/${id}`).set('Cookie', fx.cookie).expect(200)));
      const lines = details.flatMap((detail) => detail.body.lines as { materialIssueRequestLineId: number; itemId: number; requestedQty: number; transferredInQty: number }[]);
      const line = lines.find((row) => row.itemId === Number(a.lot.itemId) && row.requestedQty === 200);
      const planned = await prisma.$transaction((tx) => plannedLines(tx, { itemIds: [a.lot.itemId] }));
      return [line?.requestedQty, line?.transferredInQty, planned.find((row) => row.requestLineId === BigInt(line?.materialIssueRequestLineId ?? 0))?.plannedQty.toNumber()];
    };
    expect(await targetOf()).toEqual([210, 200]);
    expect(await openLine()).toEqual([200, 0, 200]);

    const sent = await transfer(a.workOrderId, b.workOrderId, a.lot, 30).expect(201);
    expect(await targetOf()).toEqual([210, 170]);
    expect(await openLine()).toEqual([200, 30, 170]);

    await cancel(a.workOrderId, sent.body.adjustmentId).expect(200);
    expect(await openLine()).toEqual([200, 0, 200]);
    await transfer(a.workOrderId, b.workOrderId, a.lot, 250).expect(201);
    expect(await targetOf()).toEqual([210, 0]);
    expect(await openLine()).toEqual([200, 250, 0]);
  });
});
