/**
 * 피처 017 이야기 3 — 최종 마감 뒤에는 W/O 를 고칠 수 없다(omf-all-around#363). 시험 이름 앞의 ID 는 verification.md 의 것이다.
 *
 * ⭐ S1 에는 `:finalize` 가 없어 Q7·Q8 은 최종 마감 줄을 시험이 직접 넣었다(`markFinalized`) — 검증 대상은 잠금이다(tasks T026).
 *    S2 뒤에는 `:finalize` 로 만든 최종 마감으로 Q7 을 한 번 더 돈다. Q9·Q10·Q22 는 `:finalize` 뒤다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { WorkOrderFinalizeService } from '../src/production/work-order/work-order-finalize.service';
import { FinalCloseFixture } from './support/final-close-fixture';

const AT = (hour: number, minute = 0) => `2026-11-27T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.000Z`;
const LOCKED = (message: string) => [expect.objectContaining({ field: 'workOrderId', code: 'STATE_LOCKED', message })];

describe('피처 017 최종 마감 잠금 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'FCL17');
    await fx.setup();
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  /** 품목 X W/O(P1·P2 각 100) — A-LOT 출고·투입 200(대조 일치 · 피처 020), 실적 P1 100·P2 100, POP 마감(정상). */
  async function closedWorkOrder() {
    const { workOrderId, slots } = await fx.released('x_10', 100, 2);
    const lot = await fx.materialLot('A');
    const input = await fx.consume(workOrderId, lot, 200, AT(1)).expect(201);
    const first = await fx.result(workOrderId, slots[0].lot_id, 100, AT(2)).expect(201);
    await fx.result(workOrderId, slots[1].lot_id, 100, AT(3)).expect(201);
    expect((await fx.close(workOrderId)).status).toBe(200);
    return { workOrderId, slots, lot, consumptionId: input.body.materialConsumptionId as number, resultId: first.body.productionResultId as number };
  }

  const correct = (resultId: number) => fx.http().post(`/api/production/production-results/${resultId}:correct`).set('Cookie', fx.cookie)
    .set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.wip.workerNo).send({ reasonCode: 'MISENTRY', note: '집계 오기' });
  const defect = (lotId: bigint) => fx.http().post('/api/quality/defect-records').set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
    .send({ sourceCode: 'MATERIAL', defectCodeId: Number(fx.ids.defectCode), defectQty: 1, uomId: Number(fx.uom), detectedAt: AT(6), lotId: Number(lotId) });

  it('Q7·US3-1·US3-2·FR-012·SC-004 최종 마감 W/O — 투입·투입 정정·실적·실적 정정·불량 모두 400 STATE_LOCKED 각 문구, 아무것도 남지 않는다', async () => {
    const wo = await closedWorkOrder();
    await fx.markFinalized(wo.workOrderId);
    const before = {
      consumptions: await prisma.material_consumption.count({ where: { work_order_id: wo.workOrderId } }),
      results: await prisma.production_result.count({ where: { work_order_id: wo.workOrderId } }),
      approvals: await prisma.approval_request.count({ where: { target_type_code: 'PRODUCTION_RESULT', target_id: BigInt(wo.resultId) } }),
      defects: await prisma.defect_record.count({ where: { work_order_id: wo.workOrderId } }),
    };

    const input = await fx.consume(wo.workOrderId, wo.lot, 10, AT(5)).expect(400);
    expect(input.body.errors).toEqual(LOCKED('최종 마감된 작업지시라 투입할 수 없습니다'));
    const other = await fx.issuedLot(wo.workOrderId, 5, AT(4));
    const change = await fx.http().post('/api/production/material-consumptions').set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
      .set('X-Worker-No', fx.wip.workerNo).send({
        workOrderId: Number(wo.workOrderId), itemId: Number(other.itemId), lotId: Number(other.lotId), inputQty: 5, uomId: Number(fx.uom),
        occurredAt: AT(5, 10), replacedConsumptionId: wo.consumptionId, changeReasonCode: 'NORMAL',
      }).expect(400);
    expect(change.body.errors).toEqual(LOCKED('최종 마감된 작업지시라 투입할 수 없습니다'));
    const result = await fx.result(wo.workOrderId, wo.slots[1].lot_id, 5, AT(5, 20)).expect(400);
    expect(result.body.errors).toEqual(LOCKED('최종 마감된 작업지시라 실적을 등록할 수 없습니다'));
    expect((await correct(wo.resultId).expect(400)).body.errors).toEqual(LOCKED('최종 마감된 작업지시라 실적을 정정할 수 없습니다'));
    expect((await defect(wo.lot.lotId).expect(400)).body.errors).toEqual(LOCKED('최종 마감된 작업지시라 불량을 등록할 수 없습니다'));

    expect({
      consumptions: await prisma.material_consumption.count({ where: { work_order_id: wo.workOrderId } }),
      results: await prisma.production_result.count({ where: { work_order_id: wo.workOrderId } }),
      approvals: await prisma.approval_request.count({ where: { target_type_code: 'PRODUCTION_RESULT', target_id: BigInt(wo.resultId) } }),
      defects: await prisma.defect_record.count({ where: { work_order_id: wo.workOrderId } }),
    }).toEqual(before);
  });

  it('Q7·US3-1 POP 미전송 투입이 최종 마감 뒤 도착 — 그 단말 요청은 거절된다(마감된 W/O 는 POP 범위 밖 401 「마감됐습니다」)', async () => {
    const wo = await closedWorkOrder();
    await fx.markFinalized(wo.workOrderId);
    const pop = await fx.pop(`Q7-${fx.wip.next()}`, { can_input_material: true, can_input_result: true });
    const late = await fx.asPop(fx.http().post('/api/production/material-consumptions').set('Idempotency-Key', randomUUID()), pop).send({
      workOrderId: Number(wo.workOrderId), itemId: Number(wo.lot.itemId), lotId: Number(wo.lot.lotId), inputQty: 3, uomId: Number(fx.uom), occurredAt: AT(1, 30),
    }).expect(401);
    expect(late.body.errors[0].message).toContain('이 W/O 는 마감됐습니다');
    expect(await prisma.material_consumption.count({ where: { work_order_id: wo.workOrderId } })).toBe(1);
  });

  it('Q8·US3-3·FR-014 POP 마감만 된 W/O — 투입·반납·불량은 받고, 지연 실적·실적 정정은 받지 않는다(ERP 생산입고가 송신 대기 중)', async () => {
    const wo = await closedWorkOrder();
    await fx.issue(wo.lot.lotId, 150, wo.workOrderId, AT(0, 30));
    await fx.consume(wo.workOrderId, wo.lot, 10, AT(4)).expect(201);
    const late = await fx.result(wo.workOrderId, wo.slots[1].lot_id, 5, AT(4, 10)).expect(400);
    expect(late.body.errors).toEqual(LOCKED('마감된 작업지시에는 실적을 추가할 수 없습니다.'));
    const corrected = await correct(wo.resultId).expect(400);
    expect(corrected.body.errors).toEqual([expect.objectContaining({
      scope: 'screen', code: 'STATE_LOCKED', message: '이 작업지시는 마감되어 수량을 정정할 수 없습니다. ERP 생산입고가 이미 송신 대기 중입니다.',
    })]);
    expect(await prisma.production_result.count({ where: { work_order_id: wo.workOrderId } })).toBe(2);
    const returned = await fx.returnLot(wo.lot.lotId, 20).expect(201);
    expect(returned.body.lines[0]).toMatchObject({ workOrderId: Number(wo.workOrderId), attributionCode: 'AUTO_LATEST_ISSUE' });
    await defect(wo.lot.lotId).expect(201);
  });

  it('US3-1 W/O 상세 — 최종 마감 전에는 최종 마감 칸이 없고, 최종 마감 줄이 서면 시각·방식이 보인다', async () => {
    const wo = await closedWorkOrder();
    const before = await fx.http().get(`/api/production/work-orders/${wo.workOrderId}`).set('Cookie', fx.cookie).expect(200);
    expect(before.body).toMatchObject({ statusCode: 'CLOSED', materialInputManaged: true });
    expect(before.body).not.toHaveProperty('finalizedAt');
    await fx.markFinalized(wo.workOrderId, 'AUTO');
    const after = await fx.http().get(`/api/production/work-orders/${wo.workOrderId}`).set('Cookie', fx.cookie).expect(200);
    expect(after.body).toMatchObject({ statusCode: 'CLOSED', finalizeMethodCode: 'AUTO', finalizedAt: expect.any(String) });
    expect(after.body).not.toHaveProperty('finalizedByName');
  });
  /** A-LOT 의 W/O 출고 합만큼 넣고, 두 슬롯에 실적. 마감은 하지 않는다. */
  async function issuedAndUsed(issueQty: number, useQty: number) {
    const { workOrderId, slots } = await fx.released('x_10', 100, 2);
    const lot = await fx.materialLot('A');
    await fx.issue(lot.lotId, issueQty, workOrderId, AT(0, 10));
    await fx.consume(workOrderId, lot, useQty, AT(1)).expect(201);
    await fx.result(workOrderId, slots[0].lot_id, 100, AT(2)).expect(201);
    await fx.result(workOrderId, slots[1].lot_id, 100, AT(3)).expect(201);
    return { workOrderId, slots, lot };
  }
  /** 현장 반납(소모 조정 FIELD_RETURN) — 실물은 아직 현장에 있고, 창고로 가져오면 반납 입고가 그만큼 받는다. */
  const fieldReturn = (workOrderId: bigint, lotId: bigint, qty: number) =>
    fx.http().post(`/api/production/work-orders/${workOrderId}/close-adjustments`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
      .send({ kind: 'FIELD_RETURN', lotId: Number(lotId), qty });
  /** 그 W/O 매칭에서 재료 LOT 하나의 자재 양 합. */
  const matchedOf = async (workOrderId: bigint, lotId: bigint) =>
    (await fx.relationsOf(workOrderId)).filter((row) => row.source_lot_id === lotId).reduce((acc, row) => acc + Number(row.material_qty), 0);

  it('Q7·US3-1·US3-2 `:finalize` 로 만든 최종 마감 — 투입·실적·실적 정정 400 STATE_LOCKED 각 문구', async () => {
    const wo = await closedWorkOrder();
    expect((await fx.finalize(wo.workOrderId)).status).toBe(200);
    expect((await fx.consume(wo.workOrderId, wo.lot, 10, AT(5)).expect(400)).body.errors).toEqual(LOCKED('최종 마감된 작업지시라 투입할 수 없습니다'));
    expect((await fx.result(wo.workOrderId, wo.slots[1].lot_id, 5, AT(5, 20)).expect(400)).body.errors).toEqual(LOCKED('최종 마감된 작업지시라 실적을 등록할 수 없습니다'));
    expect((await correct(wo.resultId).expect(400)).body.errors).toEqual(LOCKED('최종 마감된 작업지시라 실적을 정정할 수 없습니다'));
    expect((await defect(wo.lot.lotId).expect(400)).body.errors).toEqual(LOCKED('최종 마감된 작업지시라 불량을 등록할 수 없습니다'));
  });

  it('Q9·US3-4·FR-013 최종 마감 뒤 그 W/O 로 나간 LOT 반납 → 재고 들어옴·귀속 없음(W/O null)·매칭 그대로', async () => {
    // 220 출고 · 실적 200 — 남은 20 은 현장 반납으로 적고 최종 마감, 실물은 그 뒤에 창고로 온다(반납 여지 · 사용자 결정 2026-12-10).
    const wo = await issuedAndUsed(220, 220);
    await fieldReturn(wo.workOrderId, wo.lot.lotId, 20).expect(201);
    expect((await fx.finalize(wo.workOrderId)).status).toBe(200);
    const before = await fx.matches(wo.workOrderId);
    const response = await fx.returnLot(wo.lot.lotId, 20).expect(201);
    expect(response.body.lines[0]).toMatchObject({ workOrderId: null, attributionCode: 'NONE_FINALIZED' });
    const [line] = await prisma.material_return_line.findMany({ where: { material_return_id: BigInt(response.body.materialReturnId) } });
    expect(line).toMatchObject({ work_order_id: null, attribution_code: 'NONE_FINALIZED' });
    const onHand = await prisma.inventory_balance.aggregate({ where: { lot_id: wo.lot.lotId }, _sum: { on_hand_qty: true } });
    expect(Number(onHand._sum.on_hand_qty)).toBe(20);
    expect(await fx.matches(wo.workOrderId)).toEqual(before);
  });

  it('Q10·SC-003 반납한 LOT 을 다른 W/O 에 출고·투입 → 두 W/O 최종 마감 → LOT 별 매칭 합 ≤ 실제로 나간 양', async () => {
    // 대조가 맞게(피처 020) — 첫 W/O 220 출고·20 반납 = 200, 둘째 W/O 20 출고 = 실적 20.
    const first = await issuedAndUsed(220, 220);
    await fx.returnLot(first.lot.lotId, 20).expect(201);
    const second = await fx.released('x_10', 100, 1);
    await fx.issue(first.lot.lotId, 20, second.workOrderId, AT(4));
    await fx.consume(second.workOrderId, first.lot, 20, AT(5)).expect(201);
    await fx.result(second.workOrderId, second.slots[0].lot_id, 20, AT(6)).expect(201);
    expect((await fx.finalize(first.workOrderId)).status).toBe(200);
    expect((await fx.finalize(second.workOrderId, FinalCloseFixture.UNDER)).status).toBe(200);
    const total = (await matchedOf(first.workOrderId, first.lot.lotId)) + (await matchedOf(second.workOrderId, first.lot.lotId));
    // 실제로 현장에서 쓴 양 = 나간 240 − 돌아온 20 = 220.
    expect([await matchedOf(first.workOrderId, first.lot.lotId), await matchedOf(second.workOrderId, first.lot.lotId)]).toEqual([200, 20]);
    expect(total).toBeLessThanOrEqual(220);
  });

  it('Q22 ① 최종 마감이 W/O 를 잡은 사이 같은 W/O 로 나간 LOT 반납 → 반납은 기다렸다가 귀속 없음, 매칭은 반납 없이 · 마감 전 반납은 귀속되고 매칭 반납 합에 든다', async () => {
    const held = await issuedAndUsed(220, 220);
    await fieldReturn(held.workOrderId, held.lot.lotId, 20).expect(201);
    expect((await fx.close(held.workOrderId)).status).toBe(200);
    let pending: Promise<unknown> | undefined;
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT work_order_id FROM production.work_order WHERE work_order_id = ${held.workOrderId} FOR UPDATE`;
      pending = fx.returnLot(held.lot.lotId, 20).then((response) => response);
      await new Promise((resolve) => setTimeout(resolve, 500));
      await app.get(WorkOrderFinalizeService).finalizeWithin(tx, held.workOrderId, 'MANUAL', Number(fx.wip.ids.userId));
    }, { timeout: 20_000 });
    const late = (await pending) as { status: number; body: { lines: { attributionCode: string; workOrderId: number | null }[] } };
    expect([late.status, late.body.lines[0].attributionCode, late.body.lines[0].workOrderId]).toEqual([201, 'NONE_FINALIZED', null]);
    expect(await matchedOf(held.workOrderId, held.lot.lotId)).toBe(200);

    const early = await issuedAndUsed(220, 220);
    expect((await fx.close(early.workOrderId)).status).toBe(200);
    const returned = await fx.returnLot(early.lot.lotId, 20).expect(201);
    expect(returned.body.lines[0]).toMatchObject({ workOrderId: Number(early.workOrderId), attributionCode: 'AUTO_LATEST_ISSUE' });
    expect((await fx.finalize(early.workOrderId)).status).toBe(200);
    // 귀속된 반납은 빠진다 — 출고 220 − 반납 20 = 200(피처 020 출고 순서). 귀속된 채 매칭에서 빠지는 경우가 없다.
    expect(await matchedOf(early.workOrderId, early.lot.lotId)).toBe(200);
  });

  it('Q22 ② 옛 「요청」(REQUESTED) 반납 줄이 있는 W/O 를 최종 마감 → 반납 합에 세지 않는다', async () => {
    const wo = await issuedAndUsed(200, 200);
    const header = await prisma.material_return.create({ data: {
      material_return_no: `${fx.prefix}-${fx.run}-MR-${fx.wip.next()}`, work_order_id: wo.workOrderId, destination_warehouse_id: fx.ids.g,
      status_code: 'REQUESTED', requested_at: new Date('2026-11-20T00:00:00.000Z'),
    } });
    await prisma.material_return_line.create({ data: {
      material_return_id: header.material_return_id, line_no: 1, item_id: wo.lot.itemId, lot_id: wo.lot.lotId, return_qty: 30, uom_id: fx.uom,
      work_order_id: wo.workOrderId,
    } });
    expect((await fx.finalize(wo.workOrderId)).status).toBe(200);
    expect(await matchedOf(wo.workOrderId, wo.lot.lotId)).toBe(200);
  });
});
