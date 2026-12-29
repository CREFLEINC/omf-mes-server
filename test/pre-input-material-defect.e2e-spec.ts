/**
 * 투입 전 자재 불량(omf-all-around#540) — 출고로 받았든 이관으로 받았든, 투입하지 않은 자재의 불량은 가진 W/O 에 붙고 그 W/O 가 쓸 수 있는 양에서 빠진다.
 * 품목 X(1공정 · 투입 스캔 사용 · BOM 자재 A 개당 1).
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { transferCoverage } from '../src/core/material-issue/planned-stock';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture, PopTerminal } from './support/final-close-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const CONTRACT = 'production-02생산실행.json';
const AT = (hour: number, minute = 0) => `2026-11-30T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.000Z`;

describe('투입 전 자재 불량 (e2e)', () => {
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
    fx = new FinalCloseFixture(app, prisma, 'PID54');
    await fx.setup();
    pop = await fx.pop(`PID-${fx.wip.next()}`, { can_start_work: true, can_input_material: true });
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
  const inputs = (workOrderId: bigint) => prisma.material_consumption.findMany({
    where: { work_order_id: workOrderId, status_code: 'RECORDED', NOT: { consumption_type_code: 'CANCEL' } },
    orderBy: { material_consumption_id: 'asc' },
  });
  const lotRow = async (workOrderId: bigint, lot: { lotId: bigint }) => {
    const response = await fx.http().get(`/api/production/work-orders/${workOrderId}/issued-lots`).set('Cookie', fx.cookie).expect(200);
    expect(contractValidator(CONTRACT, 'GET /production/work-orders/{workOrderId}/issued-lots')(response.body)).toBe(true);
    return (response.body.items as Record<string, unknown>[]).find((row) => row.lotId === Number(lot.lotId));
  };

  let defectCodeId: number;
  const defect = async (lot: { lotId: bigint }, qty: number, extra: Record<string, unknown> = {}) => {
    defectCodeId ??= Number((await prisma.defect_code.findFirstOrThrow({ where: { is_active: true } })).defect_code_id);
    return fx.http().post('/api/quality/defect-records').set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).send({
      sourceCode: 'MATERIAL', defectCodeId, defectQty: qty, uomId: Number(fx.uom), detectedAt: new Date().toISOString(), lotId: Number(lot.lotId), ...extra,
    });
  };
  const adjust = (workOrderId: bigint, lot: { lotId: bigint }, kind: string, qty: number) =>
    post(`work-orders/${workOrderId}/close-adjustments`).send({ kind, lotId: Number(lot.lotId), qty, ...(kind === 'SCRAP' ? { reason: '불량' } : {}) });
  const inputQty = async (workOrderId: bigint) => (await inputs(workOrderId)).map((row) => row.input_qty.toNumber());

  it('⭐ 이관받아 투입 전인 자재 — 앞 W/O 가 투입했고 최종 마감됐어도 받은 W/O 에 붙고, 작업 시작은 불량을 뺀 양만 투입한다', async () => {
    const { from, to, lot } = await pair();
    await fx.wip.consumeOnly(from, lot, 30, AT(0, 30)).expect(201);
    await transfer(from, to, lot, 20).expect(201);
    await prisma.work_order_final_close.create({ data: { work_order_id: from, finalized_at: new Date(), method_code: 'MANUAL' } });

    const saved = await defect(lot, 5);
    expect([saved.status, saved.body.workOrderId]).toEqual([201, Number(to)]);
    expect(await lotRow(to, lot)).toMatchObject({ transferredInQty: 20, remainingQty: 15, inputState: 'NONE' });
    await start(to);
    expect(await inputQty(to)).toEqual([15]);
  });

  it('⭐ 창고에서 바로 받아 투입 전인 자재도 같다 — 투입 기록이 없어도 받는다', async () => {
    const { from, lot } = await pair();
    const saved = await defect(lot, 5);
    expect([saved.status, saved.body.workOrderId]).toEqual([201, Number(from)]);
    expect(await lotRow(from, lot)).toMatchObject({ issuedQty: 50, remainingQty: 45 });
  });

  it('이미 투입한 자재의 불량은 지금처럼 투입한 W/O 에 기록만 하고 수량을 바꾸지 않는다', async () => {
    const { from, lot } = await pair();
    await fx.wip.consumeOnly(from, lot, 30, AT(0, 30)).expect(201);
    const saved = await defect(lot, 5);
    expect([saved.status, saved.body.workOrderId]).toEqual([201, Number(from)]);
    expect(await lotRow(from, lot)).toMatchObject({ remainingQty: 50 });
  });

  it('투입한 적도 가진 W/O 도 없는 창고 자재는 400 이다', async () => {
    expect((await defect(await fx.materialLot(), 5)).status).toBe(400);
  });

  it('불량은 넘길 수 없고, 폐기하면 한 번만 빠진다 — 받은 양보다 많이 등록해도 0 아래로 가지 않는다', async () => {
    const { from, to, lot } = await pair();
    await transfer(from, to, lot, 20).expect(201);
    await defect(lot, 5);
    const { workOrderId: next } = await fx.released('x_10', 100, 1);
    expect((await transfer(to, next, lot, 16).expect(409)).body.code).toBe('QTY_EXCEEDED');
    await adjust(to, lot, 'SCRAP', 5).expect(201);
    expect(await lotRow(to, lot)).toMatchObject({ scrappedQty: 5, remainingQty: 15 });
    await defect(lot, 99);
    expect(await lotRow(to, lot)).toMatchObject({ remainingQty: 0 });
    // 전부 불량이어도 실물은 라인에 있다 — 반납할 수 있다.
    await adjust(to, lot, 'FIELD_RETURN', 15).expect(201);
  });

  it('불량을 등록하면 이관을 취소할 수 없고, 시작 취소는 막지 않는다', async () => {
    const { from, to, lot } = await pair();
    const sent = await transfer(from, to, lot, 20).expect(201);
    await defect(lot, 5);
    expect((await cancelTransfer(from, sent.body.adjustmentId).expect(409)).body.code).toBe('TRANSFER_IN_USE');
    const session = await start(to);
    await fx.asPop(fx.http().post(`/api/production/work-sessions/${session}:cancel-start`).set('Idempotency-Key', randomUUID()), pop).send().expect(204);
    expect(await lotRow(to, lot)).toMatchObject({ remainingQty: 15 });
  });

  it('이관으로 채운 출고 요청은 불량만큼 다시 열리고 창고에 피킹 지시가 난다', async () => {
    const { from, to, lot } = await pair();
    await transfer(from, to, lot, 20).expect(201);
    // 배포가 낸 요청이 먼저 채워지지 않게 닫는다.
    await prisma.material_issue_request.updateMany({ where: { work_order_id: to }, data: { closed_at: new Date() } });
    const { location: source } = await prisma.goods_issue_line.findFirstOrThrow({ where: { lot_id: lot.lotId }, select: { location: { select: { warehouse_id: true } } } });
    const request = await prisma.material_issue_request.create({ data: {
      issue_request_no: `PID-${randomUUID().slice(0, 12)}`, work_order_id: to, status_code: 'REGISTERED', whole_lot: true, released_at: new Date(),
      source_warehouse_id: source.warehouse_id,
      material_issue_request_line: { create: [{ line_no: 1, item_id: lot.itemId, requested_qty: 20, uom_id: fx.uom, whole_lot: true }] },
    }, include: { material_issue_request_line: true } });
    const line = request.material_issue_request_line[0].material_issue_request_line_id;
    const covered = async () => (await transferCoverage(prisma, [to])).get(line)?.toNumber();
    const pickings = () => prisma.picking_order.count({ where: { source_document_type_code: 'MATERIAL_ISSUE_REQUEST', source_document_id: request.material_issue_request_id } });
    expect([await covered(), await pickings()]).toEqual([20, 0]);

    expect((await defect(lot, 5)).status).toBe(201);
    expect([await covered(), await pickings()]).toEqual([15, 1]);
    // 불량을 폐기해도 모자란 양은 그대로다.
    await adjust(to, lot, 'SCRAP', 5).expect(201);
    expect(await covered()).toBe(15);
  });
});
