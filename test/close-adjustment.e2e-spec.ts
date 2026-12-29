/**
 * 피처 020 — 투입 스캔은 출고된 자재 LOT 만, W/O 출고 LOT 조회, 소모 조정(현장 반납·사용 후 폐기·투입 확인) 등록·취소·단말(omf-all-around#370).
 * 시험 이름 앞의 ID 는 verification.md · quickstart.md · state-model.md 의 것이다. 숫자는 시뮬레이터 S2·S4·S6 과 같다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture, PopTerminal } from './support/final-close-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const CONTRACT = 'production-02생산실행.json';
const AT = (hour: number, minute = 0) => `2026-11-30T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.000Z`;
const NOT_ISSUED = '남은 수량이 없는 자재입니다. 다른 자재를 스캔하세요.';

describe('피처 020 소모 조정·출고 LOT (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'CAD20');
    await fx.setup();
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  const adjust = (workOrderId: bigint, body: Record<string, unknown>, cookie: string[] = fx.cookie) =>
    fx.http().post(`/api/production/work-orders/${workOrderId}/close-adjustments`).set('Cookie', cookie).set('Idempotency-Key', randomUUID()).send(body);
  const cancel = (workOrderId: bigint, id: number, cookie: string[] = fx.cookie) =>
    fx.http().post(`/api/production/work-orders/${workOrderId}/close-adjustments/${id}:cancel`).set('Cookie', cookie).set('Idempotency-Key', randomUUID()).send();
  const popAdjust = (pop: PopTerminal, workOrderId: bigint, body: Record<string, unknown>) =>
    fx.asPop(fx.http().post(`/api/production/work-orders/${workOrderId}/close-adjustments`).set('Idempotency-Key', randomUUID()), pop).send(body);
  const popCancel = (pop: PopTerminal, workOrderId: bigint, id: number) =>
    fx.asPop(fx.http().post(`/api/production/work-orders/${workOrderId}/close-adjustments/${id}:cancel`).set('Idempotency-Key', randomUUID()), pop).send();
  const lots = async (workOrderId: bigint) => {
    const response = await fx.http().get(`/api/production/work-orders/${workOrderId}/issued-lots`).set('Cookie', fx.cookie).expect(200);
    expect(contractValidator(CONTRACT, 'GET /production/work-orders/{workOrderId}/issued-lots')(response.body)).toBe(true);
    return response.body.items as Record<string, unknown>[];
  };
  const lotRow = async (workOrderId: bigint, lotId: bigint) => (await lots(workOrderId)).find((row) => row.lotId === Number(lotId));
  const balance = async (lotId: bigint) => Number((await prisma.inventory_balance.aggregate({ where: { lot_id: lotId }, _sum: { on_hand_qty: true } }))._sum.on_hand_qty ?? 0);

  it('FR-017a 배포하면 consumptionReconcile=true · 배포 전(편성) W/O 는 false', async () => {
    const { workOrderId } = await fx.released('x_10', 100, 2);
    expect((await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } })).consumption_reconcile).toBe(true);
    const detail = await fx.http().get(`/api/production/work-orders/${workOrderId}`).set('Cookie', fx.cookie).expect(200);
    expect(detail.body.consumptionReconcile).toBe(true);
    const planned = await fx.wip.plannedWorkOrder('x_10', 100);
    expect((await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: planned } })).consumption_reconcile).toBe(false);
  });

  it('Q1·US6-1·US6-2·FR-021·I-9 스캔 사용 공정 — 출고 안 된 LOT 400 lotId, 출고된 LOT 은 출고량을 넘어도 201', async () => {
    const { workOrderId } = await fx.released('x_10', 100, 2);
    const a1 = await fx.issuedLot(workOrderId, 120, AT(0, 10));
    const a3 = await fx.materialLot('A');
    const rejected = await fx.wip.consumeOnly(workOrderId, a3, 80, AT(1)).expect(400);
    expect(rejected.body.errors).toEqual([expect.objectContaining({ field: 'lotId', code: 'INVALID', message: NOT_ISSUED })]);
    await fx.consume(workOrderId, a1, 130, AT(1, 10)).expect(201);
    expect(await prisma.material_consumption.count({ where: { work_order_id: workOrderId } })).toBe(1);
  });

  it('FR-022c 추적 시스템 연동 W/O 는 출고 LOT 검사 없음 — 스캔 사용 공정이어도 출고 안 된 LOT 을 201 로 받는다', async () => {
    const { workOrderId } = await fx.released('x_10', 100, 2);
    // 연동 W/O = 연동이 사람 없이 세운 계획(`created_automatically`)의 W/O — 이 W/O 만 그런 계획으로 옮긴다(픽스처 계획은 다른 시험과 함께 쓴다).
    const wo = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId }, include: { production_plan: true } });
    const source = wo.production_plan;
    if (!source) throw new Error(`검증용 작업지시 ${workOrderId}에 연결된 생산계획이 없습니다.`);
    const plan = await prisma.production_plan.create({ data: {
      production_order_id: source.production_order_id, plan_no: `${source.plan_no}-TS${workOrderId}`, plan_date: source.plan_date,
      planned_qty: source.planned_qty, uom_id: source.uom_id, bom_id: source.bom_id, routing_id: source.routing_id, status_code: source.status_code,
      created_automatically: true,
    } });
    await prisma.work_order.update({ where: { work_order_id: workOrderId }, data: { production_plan_id: plan.production_plan_id } });
    const notIssued = await fx.materialLot('A');
    await fx.wip.consumeOnly(workOrderId, notIssued, 80, AT(1)).expect(201);
    expect(await prisma.material_consumption.count({ where: { work_order_id: workOrderId, lot_id: notIssued.lotId } })).toBe(1);
  });

  it('스캔 미사용 공정은 지금처럼 400 STATE_LOCKED(출고 여부보다 먼저)', async () => {
    const { workOrderId } = await fx.released('q_10', 100, 1);
    const b = await fx.issuedLot(workOrderId, 100, AT(0, 10), 'B');
    const rejected = await fx.wip.consumeOnly(workOrderId, b, 10, AT(1)).expect(400);
    expect(rejected.body.errors).toEqual([expect.objectContaining({ field: 'workOrderId', code: 'STATE_LOCKED' })]);
  });

  it('Q3·US2-2·US4-4·US4-5·SC-004·US6-4 issued-lots — 현장 반납 15 → 창고 15 → 창고 5 더 = 반영 반납 15·15·20, 재고는 창고 반납만큼만', async () => {
    const { workOrderId } = await fx.released('x_10', 100, 2);
    const a1 = await fx.issuedLot(workOrderId, 120, AT(0, 10));
    const a2 = await fx.issuedLot(workOrderId, 100, AT(0, 20));
    await fx.consume(workOrderId, a1, 120, AT(1)).expect(201);
    expect(await lots(workOrderId)).toEqual([
      expect.objectContaining({ lotId: Number(a2.lotId), lotNo: a2.lotNo, issuedQty: 100, returnedQty: 0, remainingQty: 100, inputState: 'NONE', inputRequired: true, lastIssuedAt: AT(0, 20) }),
      expect.objectContaining({ lotId: Number(a1.lotId), issuedQty: 120, remainingQty: 120, inputState: 'SCANNED', inputRequired: true }),
    ]);
    const stock = await balance(a2.lotId);
    const created = await adjust(workOrderId, { kind: 'FIELD_RETURN', lotId: Number(a2.lotId), qty: 15 }).expect(201);
    expect(contractValidator(CONTRACT, 'POST /production/work-orders/{workOrderId}/close-adjustments', 201)(created.body)).toBe(true);
    expect(created.body).toMatchObject({ kind: 'FIELD_RETURN', lotNo: a2.lotNo, qty: 15, uomCode: 'EA', createdByName: expect.any(String) });
    expect(await lotRow(workOrderId, a2.lotId)).toMatchObject({ fieldReturnQty: 15, warehouseReturnQty: 0, returnedQty: 15, remainingQty: 85 });
    expect(await balance(a2.lotId)).toBe(stock);
    await fx.returnLot(a2.lotId, 15).expect(201);
    expect(await lotRow(workOrderId, a2.lotId)).toMatchObject({ fieldReturnQty: 15, warehouseReturnQty: 15, returnedQty: 15, remainingQty: 85 });
    await fx.returnLot(a2.lotId, 5).expect(201);
    expect(await lotRow(workOrderId, a2.lotId)).toMatchObject({ warehouseReturnQty: 20, returnedQty: 20, remainingQty: 80 });
    expect(await balance(a2.lotId)).toBe(stock + 20);
  });

  it('Q4·US2-5·I-1 현장 반납·폐기 합이 출고를 넘으면 409 QTY_EXCEEDED 「… (가능 n)」 meta.availableQty', async () => {
    const { workOrderId } = await fx.released('x_10', 100, 2);
    const a2 = await fx.issuedLot(workOrderId, 20, AT(0, 20));
    await adjust(workOrderId, { kind: 'FIELD_RETURN', lotId: Number(a2.lotId), qty: 15 }).expect(201);
    const over = await adjust(workOrderId, { kind: 'SCRAP', lotId: Number(a2.lotId), qty: 6, reason: '공정 중 오염' }).expect(409);
    expect([over.body.code, over.body.message, over.body.meta]).toEqual(['QTY_EXCEEDED', '이 W/O 로 나간 양보다 많이 반납·폐기할 수 없습니다 (가능 5)', { availableQty: 5 }]);
    expect(contractValidator(CONTRACT, 'POST /production/work-orders/{workOrderId}/close-adjustments', 409)(over.body)).toBe(true);
    await adjust(workOrderId, { kind: 'SCRAP', lotId: Number(a2.lotId), qty: 5, reason: '공정 중 오염' }).expect(201);
    const full = await adjust(workOrderId, { kind: 'FIELD_RETURN', lotId: Number(a2.lotId), qty: 1 }).expect(409);
    expect(full.body.meta).toEqual({ availableQty: 0 });
  });

  it('US2-4·US3-5 사유 없음 400 「사유를 입력하세요」 · 수량 ≤ 0 · 반제품·제품 LOT 「자재 LOT 이 아닙니다」 · 이 W/O 로 출고 안 된 LOT', async () => {
    const { workOrderId, slots } = await fx.released('x_10', 100, 2);
    const a = await fx.issuedLot(workOrderId, 50, AT(0, 10));
    const noReason = await adjust(workOrderId, { kind: 'SCRAP', lotId: Number(a.lotId), qty: 5, reason: '  ' }).expect(400);
    expect(noReason.body.errors).toEqual([expect.objectContaining({ field: 'reason', message: '사유를 입력하세요' })]);
    await adjust(workOrderId, { kind: 'INPUT_CONFIRM', lotId: Number(a.lotId) }).expect(400);
    await adjust(workOrderId, { kind: 'FIELD_RETURN', lotId: Number(a.lotId), qty: 0 }).expect(400);
    const product = await adjust(workOrderId, { kind: 'FIELD_RETURN', lotId: Number(slots[0].lot_id), qty: 1 }).expect(400);
    expect(product.body.errors).toEqual([expect.objectContaining({ field: 'lotId', message: '자재 LOT 이 아닙니다' })]);
    const elsewhere = await fx.materialLot('A');
    const notIssued = await adjust(workOrderId, { kind: 'FIELD_RETURN', lotId: Number(elsewhere.lotId), qty: 1 }).expect(400);
    expect(notIssued.body.errors).toEqual([expect.objectContaining({ field: 'lotId', message: '이 W/O 로 출고된 자재 LOT 이 아닙니다' })]);
    expect(await prisma.work_order_close_adjustment.count({ where: { work_order_id: workOrderId } })).toBe(0);
  });

  it('US2-6·US6-6·FR-022a 취소하면 대조·투입 확인에서 빠진다 · 목록에 취소 시각과 함께 남는다 · 두 번 취소 409', async () => {
    const { workOrderId } = await fx.released('x_10', 100, 2);
    const a = await fx.issuedLot(workOrderId, 50, AT(0, 10));
    const scrap = await adjust(workOrderId, { kind: 'SCRAP', lotId: Number(a.lotId), qty: 5, reason: '공정 중 오염' }).expect(201);
    const confirm = await adjust(workOrderId, { kind: 'INPUT_CONFIRM', lotId: Number(a.lotId), reason: '스캔 누락' }).expect(201);
    expect(confirm.body).not.toHaveProperty('qty');
    expect(await lotRow(workOrderId, a.lotId)).toMatchObject({ scrappedQty: 5, remainingQty: 45, inputState: 'CONFIRMED' });
    const again = await adjust(workOrderId, { kind: 'INPUT_CONFIRM', lotId: Number(a.lotId), reason: '또' }).expect(409);
    expect(again.body.code).toBe('ALREADY_CONFIRMED');
    await cancel(workOrderId, scrap.body.adjustmentId).expect(200);
    const cancelled = await cancel(workOrderId, confirm.body.adjustmentId).expect(200);
    expect(cancelled.body.cancelledAt).toEqual(expect.any(String));
    expect(await lotRow(workOrderId, a.lotId)).toMatchObject({ scrappedQty: 0, remainingQty: 50, inputState: 'NONE' });
    const list = await fx.http().get(`/api/production/work-orders/${workOrderId}/close-adjustments`).set('Cookie', fx.cookie).expect(200);
    expect(contractValidator(CONTRACT, 'GET /production/work-orders/{workOrderId}/close-adjustments')(list.body)).toBe(true);
    expect(list.body.items.map((row: { kind: string; cancelledAt?: string }) => [row.kind, typeof row.cancelledAt])).toEqual([['INPUT_CONFIRM', 'string'], ['SCRAP', 'string']]);
    expect((await cancel(workOrderId, scrap.body.adjustmentId).expect(409)).body.code).toBe('ALREADY_CANCELLED');
  });

  it('투입 확인은 스캔 미사용 공정 400 STATE_LOCKED · 스캔한 LOT 은 ALREADY_CONFIRMED', async () => {
    const q = await fx.released('q_10', 100, 1);
    const b = await fx.issuedLot(q.workOrderId, 100, AT(0, 10), 'B');
    const off = await adjust(q.workOrderId, { kind: 'INPUT_CONFIRM', lotId: Number(b.lotId), reason: '스캔 누락' }).expect(400);
    expect(off.body.errors).toEqual([expect.objectContaining({ field: 'kind', code: 'STATE_LOCKED' })]);
    const x = await fx.released('x_10', 100, 2);
    const a = await fx.issuedLot(x.workOrderId, 50, AT(0, 10));
    await fx.consume(x.workOrderId, a, 10, AT(1)).expect(201);
    expect((await adjust(x.workOrderId, { kind: 'INPUT_CONFIRM', lotId: Number(a.lotId), reason: '스캔 누락' }).expect(409)).body.code).toBe('ALREADY_CONFIRMED');
  });

  it('Q12·FR-025·I-5·US4-6 최종 마감 뒤 등록·취소 400 STATE_LOCKED — 현장 반납은 「… 반납 처리할 수 없습니다.」, 창고 반납은 귀속 없음', async () => {
    const { workOrderId } = await fx.released('x_10', 100, 2);
    const a = await fx.issuedLot(workOrderId, 50, AT(0, 10));
    const before = await adjust(workOrderId, { kind: 'FIELD_RETURN', lotId: Number(a.lotId), qty: 5 }).expect(201);
    await fx.markFinalized(workOrderId);
    const locked = (message: string) => [expect.objectContaining({ field: 'workOrderId', code: 'STATE_LOCKED', message })];
    expect((await adjust(workOrderId, { kind: 'FIELD_RETURN', lotId: Number(a.lotId), qty: 5 }).expect(400)).body.errors)
      .toEqual(locked('자재 사용이 확정된 W/O라 반납 처리할 수 없습니다.'));
    expect((await adjust(workOrderId, { kind: 'SCRAP', lotId: Number(a.lotId), qty: 5, reason: '오염' }).expect(400)).body.errors)
      .toEqual(locked('자재 사용이 확정된 W/O라 처리할 수 없습니다.'));
    expect((await adjust(workOrderId, { kind: 'INPUT_CONFIRM', lotId: Number(a.lotId), reason: '스캔 누락' }).expect(400)).body.errors)
      .toEqual(locked('자재 사용이 확정된 W/O라 처리할 수 없습니다.'));
    expect((await cancel(workOrderId, before.body.adjustmentId).expect(400)).body.errors).toEqual(locked('자재 사용이 확정된 W/O라 반납 처리할 수 없습니다.'));
    const received = await fx.returnLot(a.lotId, 5).expect(201);
    expect(received.body.lines[0]).toMatchObject({ attributionCode: 'NONE_FINALIZED', workOrderId: null });
  });

  it('#1855 마감 전 POP 현장 반납을 상한까지 등록하고, 같은 자재 LOT 라벨을 사유 RETURN 으로 다시 낸다', async () => {
    const { workOrderId } = await fx.released('x_10', 100, 2);
    const lot = await fx.issuedLot(workOrderId, 50, AT(0, 10));
    const pop = await fx.pop(`R-${fx.wip.next()}`, { can_return_material: true });
    const lotId = Number(lot.lotId);
    const label = (reissueReasonCode?: string) =>
      fx.asPop(fx.http().post('/api/app/document-issues').set('Idempotency-Key', randomUUID()), pop)
        .send({ documentTypeCode: 'MATERIAL_LOT_LABEL', targets: [{ targetTypeCode: 'LOT', targetId: lotId }], reissueReasonCode });
    await label().expect(201);
    await popAdjust(pop, workOrderId, { kind: 'FIELD_RETURN', lotId, qty: 50 }).expect(201);
    await popAdjust(pop, workOrderId, { kind: 'FIELD_RETURN', lotId, qty: 1 }).expect(409);
    expect((await label('RETURN').expect(201)).body.items[0]).toMatchObject({ lotId, issueSeq: 2, reissueReasonCode: 'RETURN' });
  });

  it('#1855 창고가 다 받은 현장 반납은 취소가 막히고, 일부만 받은 것은 받은 양을 남기고 나머지만 취소된다', async () => {
    const { workOrderId } = await fx.released('x_10', 100, 2);
    const lot = await fx.issuedLot(workOrderId, 50, AT(0, 10));
    const body = { kind: 'FIELD_RETURN', lotId: Number(lot.lotId), qty: 10 };
    const first = await adjust(workOrderId, body).expect(201);
    const next = await adjust(workOrderId, body).expect(201);
    // 앞선 반납부터 받은 것으로 센다 — 첫 건 10 은 다, 둘째 건은 6 만 받았다.
    await fx.returnLot(lot.lotId, 16).expect(201);
    expect((await cancel(workOrderId, first.body.adjustmentId).expect(409)).body.message).toBe('창고에서 이미 반납 입고한 반납은 취소할 수 없습니다.');
    const kept = (await cancel(workOrderId, next.body.adjustmentId).expect(200)).body;
    expect(kept).toMatchObject({ adjustmentId: next.body.adjustmentId, qty: 6 });
    expect(kept.cancelledAt).toBeUndefined();
    expect(await lotRow(workOrderId, lot.lotId)).toMatchObject({ fieldReturnQty: 16, remainingQty: 34 });
    const { body: list } = await fx.http().get(`/api/production/work-orders/${workOrderId}/close-adjustments`).set('Cookie', fx.cookie).expect(200);
    expect((list.items as { qty: number; cancelledAt?: string; createdAt: string }[]).map((row) => [row.qty, row.cancelledAt !== undefined, row.createdAt])).toEqual([
      [4, true, next.body.createdAt], [6, false, next.body.createdAt], [10, false, first.body.createdAt],
    ]);
    await cancel(workOrderId, next.body.adjustmentId).expect(409);
  });

  it('일부만 받은 봉지가 다른 W/O 로 다시 나가도 안 받은 현장 반납을 취소해 최종 마감 막힘을 푼다', async () => {
    const [one, other] = [await fx.released('x_10', 100, 2), await fx.released('x_10', 100, 2)];
    const lot = await fx.issuedLot(one.workOrderId, 25, AT(0, 10));
    const pop = await fx.pop(`R-${fx.wip.next()}`, { can_return_material: true });
    const field = await popAdjust(pop, one.workOrderId, { kind: 'FIELD_RETURN', lotId: Number(lot.lotId), qty: 22 }).expect(201);
    await fx.returnLot(lot.lotId, 16).expect(201);
    await fx.issue(lot.lotId, 16, other.workOrderId, AT(6));
    const waiting = async () => (await fx.preview(one.workOrderId)).body.returnNotReceivedLotNos as string[];
    expect(await waiting()).toEqual([lot.lotNo]);
    expect((await popCancel(pop, one.workOrderId, field.body.adjustmentId).expect(200)).body.qty).toBe(16);
    expect(await waiting()).toEqual([]);
    expect(await lotRow(one.workOrderId, lot.lotId)).toMatchObject({ remainingQty: 9 });
    expect(await lotRow(other.workOrderId, lot.lotId)).toMatchObject({ remainingQty: 16 });
  });

  it('Q13·FR-026 W-02-05 만 있는 계정은 등록·취소 403 · 목록·출고 LOT 은 읽는다', async () => {
    const { workOrderId } = await fx.released('x_10', 100, 2);
    const a = await fx.issuedLot(workOrderId, 50, AT(0, 10));
    const denied = await adjust(workOrderId, { kind: 'FIELD_RETURN', lotId: Number(a.lotId), qty: 5 }, fx.plainCookie).expect(403);
    expect(denied.body.errors[0].code).toBe('PERMISSION_DENIED');
    const created = await adjust(workOrderId, { kind: 'FIELD_RETURN', lotId: Number(a.lotId), qty: 5 }).expect(201);
    await cancel(workOrderId, created.body.adjustmentId, fx.plainCookie).expect(403);
    await fx.http().get(`/api/production/work-orders/${workOrderId}/close-adjustments`).set('Cookie', fx.plainCookie).expect(200);
    await fx.http().get(`/api/production/work-orders/${workOrderId}/issued-lots`).set('Cookie', fx.plainCookie).expect(200);
  });

  it('US4-1·US4-2·US4-3·Q13 「반납 가능」 POP — 출고 LOT 조회·현장 반납 등록(재고 그대로)·다른 종류 403·출고 안 된 LOT 400·자기 단말 것만 취소', async () => {
    const { workOrderId } = await fx.released('x_10', 100, 2);
    const a = await fx.issuedLot(workOrderId, 50, AT(0, 10));
    const pop = await fx.pop(`R-${fx.wip.next()}`, { can_return_material: true });
    const other = await fx.pop(`R-${fx.wip.next()}`, { can_return_material: true });
    const read = await fx.asPop(fx.http().get(`/api/production/work-orders/${workOrderId}/issued-lots`), pop).expect(200);
    expect(read.body.items).toEqual([expect.objectContaining({ lotId: Number(a.lotId), remainingQty: 50 })]);
    const stock = await balance(a.lotId);
    const created = await popAdjust(pop, workOrderId, { kind: 'FIELD_RETURN', lotId: Number(a.lotId), qty: 15 }).expect(201);
    expect(created.body).toMatchObject({ terminalKindCode: 'POP', terminalCode: expect.stringContaining('-R-'), workerName: expect.any(String), qty: 15 });
    expect(created.body).not.toHaveProperty('createdByName');
    expect(await balance(a.lotId)).toBe(stock);
    // 폐기는 사유 코드로 POP 도 한다(사용자 결정 2026-12-12 · pop-scrap e2e) — 투입 확인은 여전히 관리자만.
    expect((await popAdjust(pop, workOrderId, { kind: 'INPUT_CONFIRM', lotId: Number(a.lotId), reason: '스캔 누락' }).expect(403)).body.errors[0].code).toBe('PERMISSION_DENIED');
    const elsewhere = await fx.materialLot('A');
    const notIssued = await popAdjust(pop, workOrderId, { kind: 'FIELD_RETURN', lotId: Number(elsewhere.lotId), qty: 1 }).expect(400);
    expect(notIssued.body.errors).toEqual([expect.objectContaining({ field: 'lotId', message: '이 W/O 로 출고된 자재 LOT 이 아닙니다' })]);
    await popCancel(other, workOrderId, created.body.adjustmentId).expect(403);
    const mine = await popCancel(pop, workOrderId, created.body.adjustmentId).expect(200);
    expect(mine.body).not.toHaveProperty('cancelledByName');
    // 관리자가 등록한 것은 POP 이 취소하지 못한다.
    const admin = await adjust(workOrderId, { kind: 'FIELD_RETURN', lotId: Number(a.lotId), qty: 5 }).expect(201);
    await popCancel(pop, workOrderId, admin.body.adjustmentId).expect(403);
    expect(await prisma.audit_event.count({ where: { target_type_code: 'WORK_ORDER_CLOSE_ADJUSTMENT', target_id: BigInt(created.body.adjustmentId) } })).toBe(2);
  });

  it('US4-1 「반납 가능」 없는 POP 은 등록 403 · 투입 매핑 POP 은 출고 LOT 만 읽는다 · 남의 공장·없는 W/O 401 · 작업자 사번 없으면 401', async () => {
    const { workOrderId } = await fx.released('x_10', 100, 2);
    const a = await fx.issuedLot(workOrderId, 50, AT(0, 10));
    const input = await fx.pop(`I-${fx.wip.next()}`, { can_input_material: true });
    await fx.asPop(fx.http().get(`/api/production/work-orders/${workOrderId}/issued-lots`), input).expect(200);
    const denied = await popAdjust(input, workOrderId, { kind: 'FIELD_RETURN', lotId: Number(a.lotId), qty: 1 }).expect(403);
    expect(denied.body.errors[0].message).toContain('반납 처리 권한이 없습니다');
    const none = await fx.pop(`N-${fx.wip.next()}`, { can_start_work: true });
    await fx.asPop(fx.http().get(`/api/production/work-orders/${workOrderId}/issued-lots`), none).expect(403);
    const pop = await fx.pop(`R-${fx.wip.next()}`, { can_return_material: true });
    await fx.asPop(fx.http().get('/api/production/work-orders/999999999/issued-lots'), pop).expect(401);
    await fx.http().post(`/api/production/work-orders/${workOrderId}/close-adjustments`).set('Authorization', `Bearer ${pop.token}`)
      .set('Idempotency-Key', randomUUID()).send({ kind: 'FIELD_RETURN', lotId: Number(a.lotId), qty: 1 }).expect(401);
  });

  it('계약 §7 P-02-16 「반납 가능」 POP 은 마감 ∧ 최종 마감 전 W/O 를 목록(fieldReturn=true)·단건으로 읽는다 · 반납 권한 없는 POP 401 · 최종 마감 뒤 거절', async () => {
    const { workOrderId } = await fx.released('x_10', 100, 2);
    await prisma.work_order.update({ where: { work_order_id: workOrderId }, data: { status_code: 'CLOSED', closed_at: new Date() } });
    const { work_order_no: workOrderNo } = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } });
    const listPath = `/api/production/work-orders?statusCode=CLOSED&finalized=false&fieldReturn=true&q=${encodeURIComponent(workOrderNo)}&page=1&size=20`;
    const detailPath = `/api/production/work-orders/${workOrderId}`;
    const ids = (body: { items: { workOrderId: number }[] }) => body.items.map((item) => item.workOrderId);
    // 반납만 켠 단말 — 공정 매핑(작업 시작·투입·실적)이 없어도 목록에 나온다(반납은 단말 기능).
    const pop = await fx.pop(`R-${fx.wip.next()}`, { can_return_material: true });
    const listed = await fx.asPop(fx.http().get(listPath), pop).expect(200);
    expect(ids(listed.body)).toEqual([Number(workOrderId)]);
    const detail = await fx.asPop(fx.http().get(detailPath), pop).expect(200);
    expect(detail.body).toMatchObject({ workOrderId: Number(workOrderId), statusCode: 'CLOSED' });
    await fx.asPop(fx.http().get(`/api/production/work-orders/${workOrderId}/issued-lots`), pop).expect(200);
    // 반납 권한 없는 단말(투입 매핑) — 예전 범위 그대로: 목록 401, 단건 「이 W/O 는 마감됐습니다」.
    const input = await fx.pop(`I-${fx.wip.next()}`, { can_input_material: true });
    await fx.asPop(fx.http().get(listPath), input).expect(401);
    const closed = await fx.asPop(fx.http().get(detailPath), input).expect(401);
    expect(closed.body.errors[0].message).toBe('이 W/O 는 마감됐습니다 — W/O 목록을 새로 고쳐 확인하세요.');
    // 반납 가능 단말도 최종 마감 전 조건이나 fieldReturn 이 없으면 마감 W/O 목록을 못 읽는다(017 범위 그대로).
    await fx.asPop(fx.http().get(`/api/production/work-orders?statusCode=CLOSED&fieldReturn=true&q=${encodeURIComponent(workOrderNo)}`), pop).expect(401);
    await fx.asPop(fx.http().get(`/api/production/work-orders?statusCode=CLOSED&finalized=false&q=${encodeURIComponent(workOrderNo)}`), pop).expect(401);
    // 최종 마감 뒤 — 목록에서 빠지고 단건은 거절한다.
    await fx.markFinalized(workOrderId);
    expect(ids((await fx.asPop(fx.http().get(listPath), pop).expect(200)).body)).toEqual([]);
    const finalized = await fx.asPop(fx.http().get(detailPath), pop).expect(401);
    expect(finalized.body.errors[0].message).toBe('이 W/O 는 마감됐습니다 — W/O 목록을 새로 고쳐 확인하세요.');
  });

  it('계약 §7 P-02-16 진행 중 W/O — fieldReturn=true 인 「반납 가능」 단말만 공장 전체 · 붙이지 않으면 017 범위(매핑 공정) · 반납 권한 없으면 넓히지 않는다', async () => {
    // P10 W/O(단말 매핑 공정)와 P20 W/O(매핑 밖).
    const mapped = await fx.released('x_10', 100, 2);
    const other = await fx.released('oth_20', 100, 2);
    const a = await fx.issuedLot(other.workOrderId, 50, AT(0, 10));
    const noOf = async (id: bigint) => (await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: id } })).work_order_no;
    const listed = async (pop: PopTerminal, id: bigint, fieldReturn: boolean) => {
      const path = `/api/production/work-orders?open=true${fieldReturn ? '&fieldReturn=true' : ''}&q=${encodeURIComponent(await noOf(id))}&page=1&size=20`;
      return ((await fx.asPop(fx.http().get(path), pop).expect(200)).body.items as { workOrderId: number }[]).map((item) => item.workOrderId);
    };
    // 투입 + 반납 단말 — fieldReturn 없으면 매핑 공정(P10)만(017 T056), fieldReturn=true 면 공장 전체.
    const both = await fx.pop(`B-${fx.wip.next()}`, { can_input_material: true, can_return_material: true });
    expect(await listed(both, mapped.workOrderId, false)).toEqual([Number(mapped.workOrderId)]);
    expect(await listed(both, other.workOrderId, false)).toEqual([]);
    expect(await listed(both, other.workOrderId, true)).toEqual([Number(other.workOrderId)]);
    // 반납만 켠 단말 — fieldReturn=true 목록·매핑 밖 단건 200, 현장 반납 201.
    const pop = await fx.pop(`R-${fx.wip.next()}`, { can_return_material: true });
    expect(await listed(pop, other.workOrderId, false)).toEqual([]);
    expect(await listed(pop, other.workOrderId, true)).toEqual([Number(other.workOrderId)]);
    await fx.asPop(fx.http().get(`/api/production/work-orders/${other.workOrderId}`), pop).expect(200);
    await popAdjust(pop, other.workOrderId, { kind: 'FIELD_RETURN', lotId: Number(a.lotId), qty: 3 }).expect(201);
    // 반납 권한 없는 단말은 fieldReturn=true 를 붙여도 넓혀지지 않는다 · 매핑 밖 단건 401.
    const input = await fx.pop(`I-${fx.wip.next()}`, { can_input_material: true });
    expect(await listed(input, other.workOrderId, true)).toEqual([]);
    expect(await listed(input, mapped.workOrderId, true)).toEqual([Number(mapped.workOrderId)]);
    await fx.asPop(fx.http().get(`/api/production/work-orders/${other.workOrderId}`), input).expect(401);
    // 아무 기능도 안 켠 매핑 — 단건 401.
    const none = await fx.pop(`N-${fx.wip.next()}`, {});
    await fx.asPop(fx.http().get(`/api/production/work-orders/${mapped.workOrderId}`), none).expect(401);
  });

  it('US6-11 반제품 투입은 지금 규칙(출고 검사 없음) — 앞 공정 반제품 LOT 은 출고 없이 투입된다', async () => {
    const first = await fx.released('abc1_10', 100, 1);
    await fx.result(first.workOrderId, first.slots[0].lot_id, 100, AT(2)).expect(201);
    const second = await fx.released('abc1_20', 100, 1);
    await prisma.routing_operation.update({ where: { routing_operation_id: fx.wip.operations.abc1_20 }, data: { material_input_managed: true } });
    try {
      const wip = await prisma.lot.findUniqueOrThrow({ where: { lot_id: first.slots[0].lot_id } });
      await fx.consume(second.workOrderId, { lotId: wip.lot_id, itemId: wip.item_id }, 10, AT(3)).expect(201);
    } finally {
      await prisma.routing_operation.update({ where: { routing_operation_id: fx.wip.operations.abc1_20 }, data: { material_input_managed: false } });
    }
  });

  it('동시성 — 같은 LOT 현장 반납 둘이 겹쳐도 I-1 을 넘지 않는다(LOT 잠금), 등록과 최종 마감이 겹치면 W/O 잠금 순서대로', async () => {
    const { workOrderId } = await fx.released('x_10', 100, 2);
    const a = await fx.issuedLot(workOrderId, 20, AT(0, 10));
    const results = await Promise.all([1, 2].map(() => adjust(workOrderId, { kind: 'FIELD_RETURN', lotId: Number(a.lotId), qty: 15 })));
    expect(results.map((response) => response.status).sort()).toEqual([201, 409]);
    const [, race] = await Promise.all([
      fx.markFinalized(workOrderId),
      adjust(workOrderId, { kind: 'FIELD_RETURN', lotId: Number(a.lotId), qty: 1 }),
    ]);
    const after = await prisma.work_order_close_adjustment.count({ where: { work_order_id: workOrderId, cancelled_at: null } });
    expect([201, 400]).toContain(race.status);
    expect(after).toBe(race.status === 201 ? 2 : 1);
  });

  describe('채움 (S2)', () => {
    /** 품목 Q(스캔 미사용 · B 개당 1) — B-LOT1 90 출고, 실적 100 → B 모자람 10. */
    async function shortage() {
      const { workOrderId, slots } = await fx.released('q_10', 100, 1);
      const b1 = await fx.issuedLot(workOrderId, 90, AT(0, 10), 'B');
      await fx.result(workOrderId, slots[0].lot_id, 100, AT(2)).expect(201);
      return { workOrderId, slots, b1 };
    }
    const ledger = (lotId: bigint) => prisma.inventory_transaction_line.findMany({
      where: { lot_id: lotId }, include: { inventory_transaction: true }, orderBy: { inventory_transaction_line_id: 'asc' },
    });

    it('Q7·US3-1·FR-011·I-6 B-LOT5 6 채움(재고 30) → 재고 24, 원장 CLOSE_FILL·원천 WORK_ORDER_CLOSE_ADJUSTMENT · B-LOT9 4(재고 0) → 409 STOCK_UNCONFIRMED → 확인 뒤 기록만 → 최종 마감', async () => {
      const wo = await shortage();
      const b5 = await fx.materialLot('B');
      await fx.stock(b5.lotId, 30);
      const place = await prisma.location.update({ where: { location_id: fx.ids.gLocation }, data: { alias_name: '마감조정A열' } });
      const filled = await adjust(wo.workOrderId, { kind: 'FILL', lotId: Number(b5.lotId), qty: 6 }).expect(201);
      expect(contractValidator(CONTRACT, 'POST /production/work-orders/{workOrderId}/close-adjustments', 201)(filled.body)).toBe(true);
      expect(filled.body).toMatchObject({
        kind: 'FILL', qty: 6, stockPosted: true, stockLocationName: place.location_name, stockLocationCode: place.location_code, stockLocationAliasName: '마감조정A열',
      });
      expect(await fx.onHand(b5.lotId)).toBe(24);
      const [line] = await ledger(b5.lotId);
      expect(line.inventory_transaction).toMatchObject({
        transaction_type_code: 'CLOSE_FILL', source_document_type_code: 'WORK_ORDER_CLOSE_ADJUSTMENT', source_document_id: BigInt(filled.body.adjustmentId),
      });
      expect(Number(line.qty)).toBe(6);

      const b9 = await fx.materialLot('B');
      const unconfirmed = await adjust(wo.workOrderId, { kind: 'FILL', lotId: Number(b9.lotId), qty: 4 }).expect(409);
      expect([unconfirmed.body.code, unconfirmed.body.message, unconfirmed.body.meta])
        .toEqual(['STOCK_UNCONFIRMED', '실제 재고가 확인되지 않습니다. 그래도 등록하시겠습니까?', { availableQty: 0 }]);
      const recorded = await adjust(wo.workOrderId, { kind: 'FILL', lotId: Number(b9.lotId), qty: 4, stockUnconfirmed: true }).expect(201);
      expect(recorded.body.stockPosted).toBe(false);
      expect(recorded.body).not.toHaveProperty('stockLocationName');
      expect(await ledger(b9.lotId)).toEqual([]);
      expect((await fx.finalize(wo.workOrderId)).status).toBe(200);
      expect((await fx.matches(wo.workOrderId)).map(([, lot, qty]) => [lot, qty])).toEqual([[wo.b1.lotId, 90], [b5.lotId, 6], [b9.lotId, 4]]);
    });

    it('US3-3 있는 만큼도 빼지 않는다 — 재고 3 에 4 채움은 409, 확인하면 재고 3 그대로', async () => {
      const wo = await shortage();
      const b = await fx.materialLot('B');
      await fx.stock(b.lotId, 3);
      expect((await adjust(wo.workOrderId, { kind: 'FILL', lotId: Number(b.lotId), qty: 4 }).expect(409)).body.meta).toEqual({ availableQty: 3 });
      await adjust(wo.workOrderId, { kind: 'FILL', lotId: Number(b.lotId), qty: 4, stockUnconfirmed: true }).expect(201);
      expect(await fx.onHand(b.lotId)).toBe(3);
    });

    it('US3-2 잔액 행이 여럿이면 balanceId 로 고르고, 없으면 생산 창고 행부터 줄인다', async () => {
      const wo = await shortage();
      const b = await fx.materialLot('B');
      const other = await prisma.location.findUniqueOrThrow({ where: { location_id: fx.wip.ids.location } });
      const elsewhere = await fx.stock(b.lotId, 10, other.location_id);
      const production = await fx.stock(b.lotId, 10);
      await adjust(wo.workOrderId, { kind: 'FILL', lotId: Number(b.lotId), qty: 2 }).expect(201);
      const qtyOf = async (id: bigint) => Number((await prisma.inventory_balance.findUniqueOrThrow({ where: { inventory_balance_id: id } })).on_hand_qty);
      expect([await qtyOf(production), await qtyOf(elsewhere)]).toEqual([8, 10]);
      await adjust(wo.workOrderId, { kind: 'FILL', lotId: Number(b.lotId), qty: 3, balanceId: Number(elsewhere) }).expect(201);
      expect([await qtyOf(production), await qtyOf(elsewhere)]).toEqual([8, 7]);
      const foreign = await fx.materialLot('B');
      const wrong = await adjust(wo.workOrderId, { kind: 'FILL', lotId: Number(foreign.lotId), qty: 1, balanceId: Number(elsewhere) }).expect(400);
      expect(wrong.body.errors).toEqual([expect.objectContaining({ field: 'balanceId' })]);
    });

    it('US3-4·US3-5 모자라지 않은 품목 LOT 409 NOT_SHORT 「이 품목은 모자라지 않습니다」(제품 LOT 도) · 공정 반제품 LOT 400', async () => {
      const wo = await shortage();
      const a = await fx.materialLot('A');
      const notShort = await adjust(wo.workOrderId, { kind: 'FILL', lotId: Number(a.lotId), qty: 1 }).expect(409);
      expect([notShort.body.code, notShort.body.message]).toEqual(['NOT_SHORT', '이 품목은 모자라지 않습니다']);
      // 채움은 생산 LOT 도 받는다 — 이 W/O 가 만든 제품은 BOM 자재가 아니라 모자란 품목이 아니다.
      const product = await adjust(wo.workOrderId, { kind: 'FILL', lotId: Number(wo.slots[0].lot_id), qty: 1 }).expect(409);
      expect(product.body.code).toBe('NOT_SHORT');
      const { slots: wipSlots } = await fx.released('abc1_10', 10, 1);
      const wip = await adjust(wo.workOrderId, { kind: 'FILL', lotId: Number(wipSlots[0].lot_id), qty: 1 }).expect(400);
      expect(wip.body.errors).toEqual([expect.objectContaining({ field: 'lotId', message: '채움은 자재 LOT 과 생산 LOT 만 받습니다' })]);
    });

    it('Q8·US3-6·FR-013·I-6 채움 취소 — 차감분은 역전기로 재고를 되돌리고, 재고 미확인은 기록만 취소, 대조에서 빠진다', async () => {
      const wo = await shortage();
      const b5 = await fx.materialLot('B');
      await fx.stock(b5.lotId, 30);
      const posted = await adjust(wo.workOrderId, { kind: 'FILL', lotId: Number(b5.lotId), qty: 6 }).expect(201);
      const b9 = await fx.materialLot('B');
      const unposted = await adjust(wo.workOrderId, { kind: 'FILL', lotId: Number(b9.lotId), qty: 4, stockUnconfirmed: true }).expect(201);
      await cancel(wo.workOrderId, posted.body.adjustmentId).expect(200);
      expect(await fx.onHand(b5.lotId)).toBe(30);
      expect((await ledger(b5.lotId)).map((row) => row.inventory_transaction.reversal_of_transaction_id === null)).toEqual([true, false]);
      await cancel(wo.workOrderId, unposted.body.adjustmentId).expect(200);
      expect(await ledger(b9.lotId)).toEqual([]);
      const preview = await fx.preview(wo.workOrderId).expect(200);
      expect(preview.body.materials[0]).toMatchObject({ filledQty: 0, actualQty: 90, diffQty: -10, judgement: 'SHORTAGE' });
    });

    it('POP 은 채움을 등록할 수 없다(403)', async () => {
      const wo = await shortage();
      const pop = await fx.pop(`F-${fx.wip.next()}`, { can_return_material: true });
      const b = await fx.materialLot('B');
      await popAdjust(pop, wo.workOrderId, { kind: 'FILL', lotId: Number(b.lotId), qty: 1, stockUnconfirmed: true }).expect(403);
    });
  });
});
