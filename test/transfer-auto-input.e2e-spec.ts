/**
 * 이관 받은 LOT 자동 투입(사용자 결정 2026-12-17) — 앞 W/O 에서 이관 받은 자재는 받는 W/O 가 다시 스캔하지 않는다.
 * 품목 X(1공정 · 투입 스캔 사용 · BOM 자재 A 개당 1).
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture, PopTerminal } from './support/final-close-fixture';
import { expectOnceAfterFailure, sameKey } from './support/resend-after-failure';
import { contractValidator } from './support/wip-lot-fixture';

const CONTRACT = 'production-02생산실행.json';
const AT = (hour: number, minute = 0) => `2026-11-30T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.000Z`;

describe('이관 받은 LOT 자동 투입 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;
  let pop: PopTerminal;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'TAI17');
    await fx.setup();
    pop = await fx.pop(`TAI-${fx.wip.next()}`, { can_start_work: true, can_input_material: true });
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  /** 보내는 W/O(진행 중 · A-LOT 50 출고)와 받는 W/O(배포 · 아직 시작 전). */
  async function pair() {
    const { workOrderId: from } = await fx.released('x_10', 100, 1);
    const lot = await fx.issuedLot(from, 50, AT(0, 10));
    const { workOrderId: to } = await fx.released('x_10', 100, 1);
    await prisma.work_order.update({ where: { work_order_id: to }, data: { status_code: 'RELEASED' } });
    return { from, to, lot };
  }
  const post = (path: string) => fx.http().post(`/api/production/${path}`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID());
  const transfer = (from: bigint, to: bigint, lot: { lotId: bigint }, qty: number) =>
    post(`work-orders/${from}/close-adjustments`).send({ kind: 'TRANSFER', lotId: Number(lot.lotId), qty, toWorkOrderId: Number(to) });
  const cancelTransfer = (from: bigint, id: number) => post(`work-orders/${from}/close-adjustments/${id}:cancel`).send();
  const start = async (workOrderId: bigint) => {
    const response = await fx.asPop(fx.http().post('/api/production/work-sessions').set('Idempotency-Key', randomUUID()), pop)
      .send({ workOrderId: Number(workOrderId), startedAt: AT(1) }).expect(201);
    return BigInt(response.body.workSessionId);
  };
  const ALL_INPUT = '이미 모두 투입된 자재입니다. 다시 등록하지 않아도 됩니다.';
  const PARTLY_INPUT = '이관할 때 일부가 이미 투입된 자재입니다. 남은 수량만 등록해 주세요.';
  const register = (workOrderId: bigint, workSessionId: bigint, lot: { lotId: bigint; itemId: bigint }, inputQty: number) =>
    post('material-consumptions').set('X-Worker-No', pop.workerNo).send({
      workOrderId: Number(workOrderId), workSessionId: Number(workSessionId), itemId: Number(lot.itemId), lotId: Number(lot.lotId),
      inputQty, uomId: Number(fx.uom), occurredAt: AT(2),
    });
  const inputs = (workOrderId: bigint) => prisma.material_consumption.findMany({
    where: { work_order_id: workOrderId, status_code: 'RECORDED', NOT: { consumption_type_code: 'CANCEL' } },
    orderBy: { material_consumption_id: 'asc' },
  });
  const lotRow = async (workOrderId: bigint, lot: { lotId: bigint }) => {
    const response = await fx.http().get(`/api/production/work-orders/${workOrderId}/issued-lots`).set('Cookie', fx.cookie).expect(200);
    expect(contractValidator(CONTRACT, 'GET /production/work-orders/{workOrderId}/issued-lots')(response.body)).toBe(true);
    return (response.body.items as Record<string, unknown>[]).find((row) => row.lotId === Number(lot.lotId));
  };

  it('작업 시작 때 이관 받은 LOT 을 이관 양 그대로 투입으로 적는다 — 시작한 세션·작업자 · 길 TRANSFER · 단말 감사, 투입이 살아 있으면 이관 취소 409, 투입을 취소하면 이관도 취소된다', async () => {
    const { from, to, lot } = await pair();
    const sent = await transfer(from, to, lot, 30).expect(201);
    expect(await inputs(to)).toEqual([]);

    const sessionId = await start(to);
    const [row] = await inputs(to);
    const worker = await prisma.worker.findUniqueOrThrow({ where: { worker_no: pop.workerNo } });
    expect(row).toMatchObject({
      lot_id: lot.lotId, item_id: lot.itemId, work_session_id: sessionId, worker_id: worker.worker_id, input_path_code: 'TRANSFER',
      consumption_type_code: 'NORMAL', occurred_at: new Date(AT(1)),
    });
    expect(row.input_qty.toNumber()).toBe(30);
    expect(row.bom_component_id).not.toBeNull();
    expect(await prisma.audit_event.count({ where: { target_type_code: 'MATERIAL_CONSUMPTION', target_id: row.material_consumption_id } })).toBe(1);
    expect(await lotRow(to, lot)).toMatchObject({ transferredInQty: 30, inputState: 'SCANNED' });

    expect((await cancelTransfer(from, sent.body.adjustmentId).expect(409)).body.code).toBe('TRANSFER_IN_USE');
    await fx.asPop(fx.http().post(`/api/production/material-consumptions/${row.material_consumption_id}:cancel`).set('Idempotency-Key', randomUUID()), pop)
      .send({ reasonCode: 'WRONG_LOT', occurredAt: AT(2) }).expect(200);
    await cancelTransfer(from, sent.body.adjustmentId).expect(200);
  });

  it('이미 시작한 W/O 로 이관하면 그 자리에서 열린 세션에 투입으로 적는다 — 관리웹 계정의 이관은 세션 주 작업자로, 취소한 이관은 적지 않는다', async () => {
    const { from, to, lot } = await pair();
    const dropped = await transfer(from, to, lot, 10).expect(201);
    await cancelTransfer(from, dropped.body.adjustmentId).expect(200);
    const sessionId = await start(to);
    expect(await inputs(to)).toEqual([]);

    await transfer(from, to, lot, 20).expect(201);
    const worker = await prisma.worker.findUniqueOrThrow({ where: { worker_no: pop.workerNo } });
    expect((await inputs(to)).map((row) => [row.lot_id, row.input_qty.toNumber(), row.work_session_id, row.input_path_code, row.worker_id]))
      .toEqual([[lot.lotId, 20, sessionId, 'TRANSFER', worker.worker_id]]);
  });

  it('작업 시작을 취소하면 자동 투입도 취소되고, 다시 시작하면 다시 적는다', async () => {
    const { from, to, lot } = await pair();
    await transfer(from, to, lot, 30).expect(201);
    const first = await start(to);
    await expectOnceAfterFailure(prisma, sameKey(() => fx.asPop(fx.http().post(`/api/production/work-sessions/${first}:cancel-start`).set('Idempotency-Key', randomUUID()), pop).send()), 204);
    expect(await inputs(to)).toEqual([]);

    const second = await start(to);
    expect((await inputs(to)).map((row) => [row.lot_id, row.input_qty.toNumber(), row.work_session_id])).toEqual([[lot.lotId, 30, second]]);
  });

  it('이관받은 봉지를 다시 넘긴 W/O 는 작업을 시작해도 투입으로 적히지 않는다 — 일부만 다시 넘겼으면 남은 양만 적힌다', async () => {
    const { from, to, lot } = await pair();
    const other = await fx.issuedLot(from, 50, AT(0, 20));
    const { workOrderId: next } = await fx.released('x_10', 100, 1);
    await transfer(from, to, lot, 50).expect(201);
    await transfer(from, to, other, 50).expect(201);
    await transfer(to, next, lot, 50).expect(201);
    await transfer(to, next, other, 20).expect(201);

    await start(to);
    expect((await inputs(to)).map((row) => [row.lot_id, row.input_qty.toNumber()])).toEqual([[other.lotId, 30]]);
  });

  it('전에 자동으로 맞바뀐 W/O 도 작업 시작을 취소할 수 있다 — 사람이 넘긴 이관이 있으면 막는다', async () => {
    const { from, to: started, lot } = await pair();
    const taken = await fx.issuedLot(started, 25, AT(0, 10));
    const kept = await fx.issuedLot(started, 25, AT(0, 10));
    const session = await start(started);
    await fx.autoSwap({ workOrderId: from, lot }, { workOrderId: started, lot: taken }, 25);
    expect(await lotRow(started, taken)).toMatchObject({ transferredOutQty: 25 });
    expect(await lotRow(started, lot)).toMatchObject({ transferredInQty: 25 });
    const cancelStart = () => fx.asPop(fx.http().post(`/api/production/work-sessions/${session}:cancel-start`).set('Idempotency-Key', randomUUID()), pop).send();

    const sent = await transfer(started, from, kept, 5).expect(201);
    await cancelStart().expect(400);
    await cancelTransfer(started, sent.body.adjustmentId).expect(200);
    await cancelStart().expect(204);
  });

  it('이관할 때 투입된 봉지를 또 등록하면 400 이다 — 자동으로 적히지 않은 나머지는 받고, 자동 투입을 취소하면 다시 받는다', async () => {
    const { from, to, lot } = await pair();
    const workSessionId = await start(to);
    await transfer(from, to, lot, 10).expect(201);
    const check = async () => (await fx.http().get(`/api/production/work-orders/${to}/input-check`).query({ lotId: Number(lot.lotId) }).set('Cookie', fx.cookie).expect(200)).body;
    const refused = { code: 'INVALID', field: 'lotId', message: ALL_INPUT };

    expect((await register(to, workSessionId, lot, 10).expect(400)).body.errors[0]).toMatchObject(refused);
    expect(await check()).toMatchObject({ accepted: false, ...refused });

    // 같은 봉지에서 이 W/O 로 직접 출고된 몫은 자동으로 적히지 않는다 — 그만큼은 작업자가 등록한다.
    await fx.issue(lot.lotId, 20, to, AT(0, 30));
    expect(await check()).toMatchObject({ accepted: true });
    expect((await register(to, workSessionId, lot, 21).expect(400)).body.errors[0]).toMatchObject({ ...refused, message: PARTLY_INPUT });
    await register(to, workSessionId, lot, 20).expect(201);
    expect((await register(to, workSessionId, lot, 1).expect(400)).body.errors[0]).toMatchObject(refused);
    expect((await inputs(to)).map((row) => row.input_qty.toNumber())).toEqual([10, 20]);

    const [auto] = await inputs(to);
    await fx.asPop(fx.http().post(`/api/production/material-consumptions/${auto.material_consumption_id}:cancel`).set('Idempotency-Key', randomUUID()), pop)
      .send({ reasonCode: 'WRONG_LOT', occurredAt: AT(3) }).expect(200);
    await register(to, workSessionId, lot, 10).expect(201);
  });

  it('등록이 LOT 을 기다리는 사이 이관이 투입을 먼저 적으면 거절한다', async () => {
    const { from, to, lot } = await pair();
    const workSessionId = await start(to);
    await transfer(from, to, lot, 10).expect(201);
    const [auto] = await inputs(to);
    await prisma.material_consumption.update({ where: { material_consumption_id: auto.material_consumption_id }, data: { input_path_code: 'SCAN' } });

    let registering: Promise<{ status: number; message?: string }> = Promise.resolve({ status: 0 });
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT lot_id FROM trace.lot WHERE lot_id = ${lot.lotId} FOR NO KEY UPDATE`;
      registering = register(to, workSessionId, lot, 10).then((response) => ({ status: response.status, message: response.body.errors?.[0]?.message }));
      await new Promise((resolve) => setTimeout(resolve, 700));
      await tx.material_consumption.update({ where: { material_consumption_id: auto.material_consumption_id }, data: { input_path_code: 'TRANSFER' } });
    }, { timeout: 10_000 });
    expect(await registering).toEqual({ status: 400, message: ALL_INPUT });
    expect(await inputs(to)).toHaveLength(1);
  });

  it('스캔으로 이미 투입한 LOT 은 다시 적지 않는다', async () => {
    const { from, to, lot } = await pair();
    await transfer(from, to, lot, 30).expect(201);
    const sessionId = await start(to);
    // 시작 뒤 이관 받은 LOT 을 작업자가 스캔해 둔 다음 세션이 다시 열려도(멈춤 → 재개) 겹쳐 적지 않는다.
    await prisma.material_consumption.updateMany({ where: { work_order_id: to }, data: { input_path_code: 'SCAN' } });
    await prisma.work_session.update({ where: { work_session_id: sessionId }, data: { ended_at: new Date(AT(2)) } });
    await start(to);
    expect((await inputs(to)).map((row) => row.input_path_code)).toEqual(['SCAN']);
  });
});
