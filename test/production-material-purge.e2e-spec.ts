/**
 * POP 퍼지 기록(P-02-04 퍼지 탭 · 사용자 결정 2026-12-11) — 재고 원장 없음 · W/O 남은 LOT 양에서 빠짐 · 남은 양 초과 409 · 취소.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture, PopTerminal } from './support/final-close-fixture';
import { contractValidator } from './support/wip-lot-fixture';
import { expectOnceAfterFailure, sameKey } from './support/resend-after-failure';

const CONTRACT = 'production-02생산실행.json';
const AT = (hour: number, minute = 0) => `2026-12-11T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.000Z`;

describe('POP 퍼지 기록 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'PRG', ['P-02-04']);
    await fx.setup();
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  const body = (workOrderId: bigint, lotId: bigint, purgeQty: number, extra: Record<string, unknown> = {}) => ({
    workOrderId: Number(workOrderId), lotId: Number(lotId), purgeQty, uomId: Number(fx.uom), reasonCode: 'COLOR_CHANGE', occurredAt: AT(2), ...extra,
  });
  const purge = (pop: PopTerminal, payload: Record<string, unknown>, key = randomUUID()) =>
    fx.asPop(fx.http().post('/api/production/purges').set('Idempotency-Key', key), pop).send(payload);
  const cancel = (pop: PopTerminal, purgeId: number) =>
    fx.asPop(fx.http().post(`/api/production/purges/${purgeId}:cancel`).set('Idempotency-Key', randomUUID()), pop).send();
  const remaining = async (workOrderId: bigint, lotId: bigint) => {
    const response = await fx.http().get(`/api/production/work-orders/${workOrderId}/issued-lots`).set('Cookie', fx.cookie).expect(200);
    return (response.body.items as { lotId: number; remainingQty: number }[]).find((row) => row.lotId === Number(lotId))?.remainingQty;
  };
  const resultPop = () => fx.pop(`R-${fx.wip.next()}`, { can_input_result: true });
  const adminPurge = (payload: Record<string, unknown>) =>
    fx.http().post('/api/production/purges').set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.wip.workerNo).send(payload);
  const adjust = (workOrderId: bigint, payload: Record<string, unknown>) =>
    fx.http().post(`/api/production/work-orders/${workOrderId}/close-adjustments`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).send(payload);

  it('퍼지를 기록하면 재고 원장은 그대로고 W/O 남은 양만 줄어든다 — 설비는 단말 설비', async () => {
    const { workOrderId } = await fx.released('x_10', 100, 2);
    const lot = await fx.issuedLot(workOrderId, 120, AT(0, 10));
    const pop = await resultPop();
    const equipment = await prisma.equipment.create({ data: {
      plant_id: fx.wip.ids.plant, equipment_code: `PRG-${fx.run}-EQ${fx.wip.next()}`, equipment_name: '사출기', equipment_type_code: 'INJECTION', status_code: 'RUNNING',
    } });
    await prisma.terminal.update({ where: { terminal_id: pop.terminalId }, data: { equipment_id: equipment.equipment_id } });
    const ledger = await prisma.inventory_transaction_line.count({ where: { lot_id: lot.lotId } });
    const stock = await fx.onHand(lot.lotId);

    const created = await expectOnceAfterFailure(prisma, sameKey(() => purge(pop, body(workOrderId, lot.lotId, 7))), 201);
    expect(contractValidator(CONTRACT, 'POST /production/purges', 201)(created.body)).toBe(true);
    expect(created.body).toMatchObject({
      workOrderId: Number(workOrderId), lotId: Number(lot.lotId), lotNo: lot.lotNo, purgeQty: 7, reasonCode: 'COLOR_CHANGE', reasonName: '색 교체',
      equipmentId: Number(equipment.equipment_id), workerNo: pop.workerNo, cancelledAt: null,
    });
    expect(await prisma.inventory_transaction_line.count({ where: { lot_id: lot.lotId } })).toBe(ledger);
    expect(await fx.onHand(lot.lotId)).toBe(stock);
    expect(await remaining(workOrderId, lot.lotId)).toBe(113);

    const listed = await fx.asPop(fx.http().get(`/api/production/purges?workOrderId=${workOrderId}`), pop).expect(200);
    expect(contractValidator(CONTRACT, 'GET /production/purges')(listed.body)).toBe(true);
    expect(listed.body.items).toEqual([expect.objectContaining({ purgeId: created.body.purgeId })]);
    expect(await prisma.audit_event.count({ where: { target_type_code: 'MATERIAL_PURGE', target_id: BigInt(created.body.purgeId) } })).toBe(1);
  });

  it('남은 양(출고 − 반납 − 폐기 − 퍼지)을 넘으면 409 QTY_EXCEEDED · meta.availableQty', async () => {
    const { workOrderId } = await fx.released('x_10', 100, 2);
    const lot = await fx.issuedLot(workOrderId, 20, AT(0, 10));
    const pop = await resultPop();
    await fx.http().post(`/api/production/work-orders/${workOrderId}/close-adjustments`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
      .send({ kind: 'SCRAP', lotId: Number(lot.lotId), qty: 5, reason: '오염' }).expect(201);
    await purge(pop, body(workOrderId, lot.lotId, 10)).expect(201);
    const over = await purge(pop, body(workOrderId, lot.lotId, 6)).expect(409);
    expect([over.body.code, over.body.message, over.body.meta]).toEqual(['QTY_EXCEEDED', '이 W/O 에 남은 양보다 많이 퍼지할 수 없습니다 (가능 5)', { availableQty: 5 }]);
    expect(contractValidator(CONTRACT, 'POST /production/purges', 409)(over.body)).toBe(true);
    await purge(pop, body(workOrderId, lot.lotId, 5)).expect(201);
  });

  it('출고 안 된 LOT · LOT 단위와 다른 단위 · 소수 자리 초과 · 목록 밖 사유 · 다른 W/O 세션은 400', async () => {
    const { workOrderId } = await fx.released('x_10', 100, 2);
    const lot = await fx.issuedLot(workOrderId, 50, AT(0, 10));
    const pop = await resultPop();
    const elsewhere = await fx.materialLot('A');
    const notIssued = await purge(pop, body(workOrderId, elsewhere.lotId, 1)).expect(400);
    expect(notIssued.body.errors).toEqual([expect.objectContaining({ field: 'lotId', code: 'INVALID', message: '이 W/O 로 출고된 자재 LOT 이 아닙니다' })]);
    const kg = await prisma.uom.create({ data: { uom_code: `PRG-${fx.run}-KG${fx.wip.next()}`, uom_name: 'kg', decimal_scale: 3 } });
    const unit = await purge(pop, body(workOrderId, lot.lotId, 1, { uomId: Number(kg.uom_id) })).expect(400);
    expect(unit.body.errors).toEqual([expect.objectContaining({ field: 'uomId', code: 'INVALID' })]);
    const decimals = await purge(pop, body(workOrderId, lot.lotId, 1.5)).expect(400);
    expect(decimals.body.errors).toEqual([expect.objectContaining({ field: 'purgeQty', code: 'RANGE' })]);
    const reason = await purge(pop, body(workOrderId, lot.lotId, 1, { reasonCode: 'NOPE' })).expect(400);
    expect(reason.body.errors).toEqual([expect.objectContaining({ field: 'reasonCode' })]);
    const other = await fx.released('x_10', 100, 2);
    const session = await prisma.work_session.create({ data: {
      work_order_id: other.workOrderId, session_no: 1, terminal_id: pop.terminalId, started_at: new Date(AT(1)), status_code: 'IN_PROGRESS',
      idempotency_key: randomUUID(),
    } });
    const foreign = await fx.http().post('/api/production/purges').set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.wip.workerNo)
      .send(body(workOrderId, lot.lotId, 1, { workSessionId: Number(session.work_session_id) })).expect(400);
    expect(foreign.body.errors).toEqual([expect.objectContaining({ field: 'workSessionId', code: 'INVALID' })]);
    expect(await prisma.material_purge.count({ where: { work_order_id: workOrderId } })).toBe(0);
  });

  it('취소하면 남은 양이 돌아오고, 두 번 취소는 409 ALREADY_CANCELLED', async () => {
    const { workOrderId } = await fx.released('x_10', 100, 2);
    const lot = await fx.issuedLot(workOrderId, 30, AT(0, 10));
    const pop = await resultPop();
    const created = await purge(pop, body(workOrderId, lot.lotId, 12)).expect(201);
    expect(await remaining(workOrderId, lot.lotId)).toBe(18);
    const cancelled = await expectOnceAfterFailure(prisma, sameKey(() => cancel(pop, created.body.purgeId)), 200);
    expect(contractValidator(CONTRACT, 'POST /production/purges/{purgeId}:cancel', 200)(cancelled.body)).toBe(true);
    expect(cancelled.body.cancelledAt).toEqual(expect.any(String));
    expect(await remaining(workOrderId, lot.lotId)).toBe(30);
    const again = await cancel(pop, created.body.purgeId).expect(409);
    expect(again.body.code).toBe('ALREADY_CANCELLED');
  });

  it('최종 마감된 W/O 에는 기록·취소 모두 400 STATE_LOCKED', async () => {
    const { workOrderId } = await fx.released('x_10', 100, 2);
    const lot = await fx.issuedLot(workOrderId, 30, AT(0, 10));
    const pop = await resultPop();
    const created = await purge(pop, body(workOrderId, lot.lotId, 2)).expect(201);
    await fx.markFinalized(workOrderId);
    const locked = await fx.http().post('/api/production/purges').set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.wip.workerNo)
      .send(body(workOrderId, lot.lotId, 1)).expect(400);
    expect(locked.body.errors).toEqual([expect.objectContaining({ field: 'workOrderId', code: 'STATE_LOCKED', message: '자재 사용이 확정된 W/O라 퍼지를 기록할 수 없습니다.' })]);
    const cancelLocked = await fx.http().post(`/api/production/purges/${created.body.purgeId}:cancel`).set('Cookie', fx.cookie)
      .set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.wip.workerNo).send().expect(400);
    expect(cancelLocked.body.errors).toEqual([expect.objectContaining({ field: 'workOrderId', code: 'STATE_LOCKED' })]);
  });

  it('같은 Idempotency-Key 로 다시 보내면 한 건만 남는다', async () => {
    const { workOrderId } = await fx.released('x_10', 100, 2);
    const lot = await fx.issuedLot(workOrderId, 30, AT(0, 10));
    const pop = await resultPop();
    const key = randomUUID();
    const first = await purge(pop, body(workOrderId, lot.lotId, 3), key).expect(201);
    const second = await purge(pop, body(workOrderId, lot.lotId, 3), key).expect(201);
    expect(second.body.purgeId).toBe(first.body.purgeId);
    expect(await prisma.material_purge.count({ where: { work_order_id: workOrderId } })).toBe(1);
  });

  it('「실적 입력」이 꺼진 POP 단말은 켤 곳을 알리는 401 · 작업자 사번 없으면 401', async () => {
    const { workOrderId } = await fx.released('x_10', 100, 2);
    const lot = await fx.issuedLot(workOrderId, 30, AT(0, 10));
    const input = await fx.pop(`I-${fx.wip.next()}`, { can_input_material: true });
    const denied = await purge(input, body(workOrderId, lot.lotId, 1)).expect(401);
    expect(denied.body.errors[0]).toMatchObject({ code: 'PERMISSION_DENIED', message: expect.stringContaining('「실적 입력」을 켜세요') });
    const pop = await resultPop();
    await fx.http().post('/api/production/purges').set('Authorization', `Bearer ${pop.token}`).set('Idempotency-Key', randomUUID())
      .send(body(workOrderId, lot.lotId, 1)).expect(401);
  });

  it('퍼지는 최종 마감 대조의 실제 사용량에서 빠지고 purgedQty 로 보인다 — 출고 220 · 기대 200 · 퍼지 20 이면 MATCH 로 최종 마감', async () => {
    const { workOrderId, slots } = await fx.released('x_10', 100, 2);
    const first = await fx.issuedLot(workOrderId, 120, AT(0, 10));
    const second = await fx.issuedLot(workOrderId, 100, AT(0, 11));
    await fx.consume(workOrderId, first, 120, AT(1)).expect(201);
    await fx.consume(workOrderId, second, 100, AT(1, 1)).expect(201);
    await adminPurge(body(workOrderId, first.lotId, 20)).expect(201);
    await fx.result(workOrderId, slots[0].lot_id, 100, AT(3)).expect(201);
    await fx.result(workOrderId, slots[1].lot_id, 100, AT(4)).expect(201);
    expect((await fx.close(workOrderId)).status).toBe(200);

    const lots = await fx.http().get(`/api/production/work-orders/${workOrderId}/issued-lots`).set('Cookie', fx.cookie).expect(200);
    expect(contractValidator(CONTRACT, 'GET /production/work-orders/{workOrderId}/issued-lots')(lots.body)).toBe(true);
    expect(lots.body.items).toContainEqual(expect.objectContaining({ lotId: Number(first.lotId), purgedQty: 20, scrappedQty: 0, remainingQty: 100 }));
    const preview = await fx.preview(workOrderId).expect(200);
    expect(contractValidator(CONTRACT, 'GET /production/work-orders/{workOrderId}/final-close-preview')(preview.body)).toBe(true);
    expect(preview.body.materials).toEqual([expect.objectContaining({
      itemId: Number(fx.itemA), expectedQty: 200, issuedQty: 220, scrappedQty: 0, purgedQty: 20, actualQty: 200, diffQty: 0, judgement: 'MATCH',
    })]);
    expect((await fx.finalize(workOrderId)).status).toBe(200);
    // 계보 매칭도 퍼지를 덜어 낸 양으로 잇는다 — 자재 합이 실제 사용량과 같다.
    expect((await fx.matches(workOrderId)).reduce((sum, [, , qty]) => sum + qty, 0)).toBe(200);
  });

  it('현장 반납·반납 입고 상한과 넘김 취소도 퍼지를 본다 — 출고 20 · 퍼지 15 면 현장 반납 6 은 409(가능 5) · 반납 입고 6 은 400, 받은 W/O 가 퍼지하면 넘김 취소 409', async () => {
    const { workOrderId } = await fx.released('x_10', 100, 2);
    const lot = await fx.issuedLot(workOrderId, 20, AT(0, 10));
    await adminPurge(body(workOrderId, lot.lotId, 15)).expect(201);
    const over = await adjust(workOrderId, { kind: 'FIELD_RETURN', lotId: Number(lot.lotId), qty: 6 }).expect(409);
    expect([over.body.code, over.body.meta]).toEqual(['QTY_EXCEEDED', { availableQty: 5 }]);
    await adjust(workOrderId, { kind: 'FIELD_RETURN', lotId: Number(lot.lotId), qty: 5 }).expect(201);
    // 반납 입고 상한도 퍼지를 뺀다 — 실적이 없어 기대 0 이면 남은 5 까지다.
    const returnOver = await fx.returnLot(lot.lotId, 6).expect(400);
    expect(returnOver.body.errors).toEqual([expect.objectContaining({ field: 'lines[0].returnQty', code: 'RANGE' })]);
    await fx.returnLot(lot.lotId, 5).expect(201);

    const from = await fx.released('x_10', 100, 2);
    const to = await fx.released('x_10', 100, 2);
    const sentLot = await fx.issuedLot(from.workOrderId, 50, AT(0, 10));
    const sent = await adjust(from.workOrderId, { kind: 'TRANSFER', lotId: Number(sentLot.lotId), qty: 30, toWorkOrderId: Number(to.workOrderId) }).expect(201);
    const purged = await adminPurge(body(to.workOrderId, sentLot.lotId, 3)).expect(201);
    const inUse = await fx.http().post(`/api/production/work-orders/${from.workOrderId}/close-adjustments/${sent.body.adjustmentId}:cancel`)
      .set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).send().expect(409);
    expect(inUse.body.code).toBe('TRANSFER_IN_USE');
    await fx.http().post(`/api/production/purges/${purged.body.purgeId}:cancel`).set('Cookie', fx.cookie)
      .set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.wip.workerNo).send().expect(200);
    await fx.http().post(`/api/production/work-orders/${from.workOrderId}/close-adjustments/${sent.body.adjustmentId}:cancel`)
      .set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).send().expect(200);
  });
});
