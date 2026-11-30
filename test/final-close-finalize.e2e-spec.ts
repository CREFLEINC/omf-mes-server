/**
 * 피처 017 이야기 4 — POP 마감 없이도 최종 마감, 미리보기 안내, 권한(omf-all-around#363). 시험 이름 앞의 ID 는 verification.md 의 것이다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture } from './support/final-close-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const CONTRACT = 'production-02생산실행.json';
const AT = (hour: number, minute = 0) => `2026-11-27T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.000Z`;

describe('피처 017 최종 마감 — 관리웹 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'FCF17');
    await fx.setup();
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  /** 품목 X W/O(슬롯 둘) — A 120 투입, P1 100 실적(P2 는 비어 폐번 대상). */
  async function inProgress() {
    const { workOrderId, slots } = await fx.released('x_10', 100, 2);
    const lot = await fx.materialLot('A');
    await fx.consume(workOrderId, lot, 120, AT(1)).expect(201);
    const result = await fx.result(workOrderId, slots[0].lot_id, 100, AT(2)).expect(201);
    return { workOrderId, slots, lot, resultId: BigInt(result.body.productionResultId) };
  }

  it('Q11·US4-1·FR-007 진행 중 W/O 를 바로 최종 마감 → 마감 효과(상태 CLOSED·빈 슬롯 폐번·ERP 아웃박스 IF_WO_CLOSE) + 최종 마감 줄 + 매칭', async () => {
    const wo = await inProgress();
    const response = await fx.finalize(wo.workOrderId, { ...FinalCloseFixture.UNDER, remarks: '바로 최종 마감' });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ statusCode: 'CLOSED', closeJudgmentCode: 'UNDER', finalizeMethodCode: 'MANUAL', finalizedByName: expect.any(String), erpMessageQueued: true });
    const slots = await fx.wip.slots(wo.workOrderId);
    expect(slots.map((slot) => slot.lifecycle_status_code)).toEqual(['ACTIVE', 'VOIDED']);
    expect(await prisma.integration_message.count({ where: { target_type_code: 'WORK_ORDER', target_id: wo.workOrderId, interface_code: 'IF-WO-CLOSE-SEND' } })).toBe(1);
    expect(await fx.matches(wo.workOrderId)).toEqual([[wo.slots[0].lot_id, wo.lot.lotId, 120, 'FINAL_CLOSE_INPUT_ORDER']]);
  });

  it('Q11·FR-007 완료·중단 W/O 도 바로 최종 마감된다 · POP 마감된 W/O 는 본문 없이 최종 마감만', async () => {
    for (const status of ['COMPLETED', 'SUSPENDED']) {
      const wo = await inProgress();
      await prisma.work_order.update({ where: { work_order_id: wo.workOrderId }, data: { status_code: status } });
      const response = await fx.finalize(wo.workOrderId, FinalCloseFixture.UNDER);
      expect([status, response.status, response.body.statusCode]).toEqual([status, 200, 'CLOSED']);
    }
    const closed = await inProgress();
    expect((await fx.close(closed.workOrderId, FinalCloseFixture.UNDER)).status).toBe(200);
    const response = await fx.finalize(closed.workOrderId);
    expect(response.status).toBe(200);
    expect(await prisma.integration_message.count({ where: { target_type_code: 'WORK_ORDER', target_id: closed.workOrderId, interface_code: 'IF-WO-CLOSE-SEND' } })).toBe(1);
  });

  it('contracts §1 이미 최종 마감 409 ALREADY_FINALIZED · 배포 전(편성) W/O 400 STATE_LOCKED 「최종 마감할 수 없는 작업지시 상태입니다」', async () => {
    const wo = await inProgress();
    expect((await fx.finalize(wo.workOrderId, FinalCloseFixture.UNDER)).status).toBe(200);
    const again = await fx.finalize(wo.workOrderId);
    expect([again.status, again.body.code, again.body.message]).toEqual([409, 'ALREADY_FINALIZED', '이미 최종 마감된 작업지시입니다']);
    const planned = await fx.wip.plannedWorkOrder('x_10', 100);
    const rejected = await fx.finalize(planned, FinalCloseFixture.UNDER);
    expect([rejected.status, rejected.body.errors]).toEqual([400, [expect.objectContaining({ code: 'STATE_LOCKED', message: '최종 마감할 수 없는 작업지시 상태입니다' })]]);
  });

  it('Q12·US4-2 열린 작업 세션 409 OPEN_SESSION_EXISTS · 승인 대기 실적 정정 409 APPROVAL_IN_PROGRESS(meta.pendingCount) — 아무것도 바뀌지 않는다', async () => {
    const open = await inProgress();
    const pop = await fx.pop(`Q12-${fx.wip.next()}`, { can_start_work: true });
    await fx.asPop(fx.http().post('/api/production/work-sessions').set('Idempotency-Key', randomUUID()), pop)
      .send({ workOrderId: Number(open.workOrderId), startedAt: AT(3) }).expect(201);
    const blocked = await fx.finalize(open.workOrderId, FinalCloseFixture.UNDER);
    expect([blocked.status, blocked.body.code, blocked.body.openSessions?.length]).toEqual([409, 'OPEN_SESSION_EXISTS', 1]);

    const pending = await inProgress();
    expect((await fx.close(pending.workOrderId, FinalCloseFixture.UNDER)).status).toBe(200);
    await prisma.approval_request.create({ data: {
      approval_request_no: `${fx.prefix}-${fx.run}-AP-${fx.wip.next()}`, approval_type_code: 'PRODUCTION_RESULT_CORRECT', target_type_code: 'PRODUCTION_RESULT',
      target_id: pending.resultId, requested_at: new Date(), status_code: 'PENDING', reason: '수량 정정', requested_by: fx.wip.ids.userId,
    } });
    const waiting = await fx.finalize(pending.workOrderId);
    expect([waiting.status, waiting.body.code, waiting.body.meta, waiting.body.message])
      .toEqual([409, 'APPROVAL_IN_PROGRESS', { pendingCount: 1 }, '승인 대기 중인 실적 정정이 1건 있습니다 — 승인·반려 뒤 최종 마감하세요']);
    const preview = await fx.preview(pending.workOrderId).expect(200);
    expect(preview.body).toMatchObject({ pendingCorrectionCount: 1, openSessionCount: 0 });
    for (const id of [open.workOrderId, pending.workOrderId]) {
      expect(await prisma.work_order_final_close.count({ where: { work_order_id: id } })).toBe(0);
      expect(await fx.relationsOf(id)).toEqual([]);
    }
    expect((await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: open.workOrderId } })).status_code).toBe('IN_PROGRESS');
  });

  it('Q13·US4-3·US4-4·FR-009 미리보기 — 출고·투입·반납·쓴 양·소요량·남은 양·스캔 부족·환산 불가 LOT·자동 최종 마감 날짜, 안내가 있어도 최종 마감된다', async () => {
    const { workOrderId, slots } = await fx.released('x_10', 100, 2);
    const [a1, a2, a3] = [await fx.materialLot('A'), await fx.materialLot('A'), await fx.materialLot('A')];
    await fx.issue(a1.lotId, 150, workOrderId, AT(0, 10));
    await fx.consume(workOrderId, a1, 120, AT(1)).expect(201);
    await fx.consume(workOrderId, a2, 50, AT(1, 30)).expect(201);
    // 투입은 그 W/O 로 출고된 LOT 만(피처 020) — A3 도 EA 로 출고해 둔다(BOX 투입이라 환산 불가로 매칭에서 빠진다).
    await fx.issue(a3.lotId, 2, workOrderId, AT(0, 15));
    const box = await prisma.uom.findFirstOrThrow({ where: { uom_code: 'BOX' } });
    await fx.http().post('/api/production/material-consumptions').set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.wip.workerNo)
      .send({ workOrderId: Number(workOrderId), itemId: Number(a3.itemId), lotId: Number(a3.lotId), inputQty: 2, uomId: Number(box.uom_id), occurredAt: AT(1, 40) }).expect(201);
    await fx.returnLot(a1.lotId, 20).expect(201);
    await fx.result(workOrderId, slots[0].lot_id, 100, AT(2)).expect(201);
    await fx.result(workOrderId, slots[1].lot_id, 100, AT(3)).expect(201);

    const before = await fx.preview(workOrderId).expect(200);
    expect(contractValidator(CONTRACT, 'GET /production/work-orders/{workOrderId}/final-close-preview')(before.body)).toBe(true);
    expect(before.body).toMatchObject({ closed: false, finalized: false, autoFinalizeOn: null, materialInputScan: true, openSessionCount: 0, pendingCorrectionCount: 0 });
    expect(before.body.productionLots.map((lot: { producedQty: number }) => lot.producedQty)).toEqual([100, 100]);
    expect(before.body.materials).toEqual([{
      itemId: Number(fx.itemA), itemCode: expect.any(String), itemName: expect.any(String), uomCode: 'EA', source: 'INPUT',
      issueQty: 200, inputQty: 170, returnQty: 20, usedQty: 170, requiredQty: 200, leftoverQty: 10, shortageQty: 30,
      uomConvertible: false, noSource: false, lotCount: 2, unconvertibleLotNos: [a3.lotNo],
    }]);

    expect((await fx.close(workOrderId)).status).toBe(200);
    const closedAt = (await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } })).closed_at as Date;
    const local = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }).format(closedAt);
    const expected = new Date(`${local}T00:00:00.000Z`);
    expected.setUTCDate(expected.getUTCDate() + 3);
    expect((await fx.preview(workOrderId).expect(200)).body.autoFinalizeOn).toBe(expected.toISOString().slice(0, 10));
    // 공장 정책 0 = 끔 → 날짜 없음.
    const policy = await prisma.operation_policy.create({ data: {
      policy_code: 'WORK_ORDER_AUTO_FINALIZE_DAYS', plant_id: fx.wip.ids.plant, value_numeric: 0, effective_from: new Date('2026-01-01T00:00:00.000Z'),
    } });
    try {
      expect((await fx.preview(workOrderId).expect(200)).body.autoFinalizeOn).toBeNull();
    } finally {
      await prisma.operation_policy.delete({ where: { operation_policy_id: policy.operation_policy_id } });
    }

    const response = await fx.finalize(workOrderId);
    expect(response.status).toBe(200);
    // 환산 불가 LOT(A3)은 매칭에서 빠진다 — A1 쓴 양 min(120, 150 − 20) = 120, A2 는 출고가 없어 스캔 50(G-9).
    const matched = await fx.matches(workOrderId);
    expect(matched.map(([, lot, qty]) => [lot, qty]).reduce((acc, [lot, qty]) => acc.set(lot as bigint, (acc.get(lot as bigint) ?? 0) + (qty as number)), new Map<bigint, number>()))
      .toEqual(new Map([[a1.lotId, 120], [a2.lotId, 50]]));
    expect((await fx.preview(workOrderId).expect(200)).body.finalized).toBe(true);
  });

  it('Q14·US4-6·FR-006 권한 없는 계정 403 · POP 단말 토큰은 부를 수 없다(401 — 관리웹 계정만)', async () => {
    const wo = await inProgress();
    const denied = await fx.finalize(wo.workOrderId, FinalCloseFixture.UNDER, fx.plainCookie);
    expect([denied.status, denied.body.errors[0].code]).toEqual([403, 'PERMISSION_DENIED']);
    await fx.http().get(`/api/production/work-orders/${wo.workOrderId}/final-close-preview`).set('Cookie', fx.plainCookie).expect(200);
    const pop = await fx.pop(`Q14-${fx.wip.next()}`, { can_start_work: true, can_close_work_order: true });
    await fx.asPop(fx.http().post(`/api/production/work-orders/${wo.workOrderId}:finalize`).set('Idempotency-Key', randomUUID())
      .set('If-Match', String(await fx.version(wo.workOrderId))), pop).send(FinalCloseFixture.UNDER).expect(401);
    expect(await prisma.work_order_final_close.count({ where: { work_order_id: wo.workOrderId } })).toBe(0);
  });
  it('Q15·US4-5·FR-010 W/O 목록 statusCode=CLOSED&finalized=false — POP 마감됐고 최종 마감 안 된 W/O 만', async () => {
    const waiting = await inProgress();
    expect((await fx.close(waiting.workOrderId, FinalCloseFixture.UNDER)).status).toBe(200);
    const done = await inProgress();
    expect((await fx.finalize(done.workOrderId, FinalCloseFixture.UNDER)).status).toBe(200);
    const running = await inProgress();
    const list = async (finalized: boolean) => {
      const response = await fx.http().get('/api/production/work-orders').set('Cookie', fx.cookie)
        .query({ statusCode: 'CLOSED', finalized, productionPlanId: Number(fx.wip.ids.planX), size: 200 }).expect(200);
      return (response.body.items as { workOrderId: number }[]).map((row) => row.workOrderId);
    };
    const notYet = await list(false);
    expect(notYet).toContain(Number(waiting.workOrderId));
    expect(notYet).not.toContain(Number(done.workOrderId));
    expect(notYet).not.toContain(Number(running.workOrderId));
    const finalized = await list(true);
    expect(finalized).toContain(Number(done.workOrderId));
    expect(finalized).not.toContain(Number(waiting.workOrderId));
  });
});
