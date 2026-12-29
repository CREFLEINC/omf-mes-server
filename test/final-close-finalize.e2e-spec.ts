/**
 * 피처 017 이야기 4 — POP 마감 없이도 최종 마감, 미리보기 안내, 권한(omf-all-around#363). 시험 이름 앞의 ID 는 verification.md 의 것이다.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { SESSION_COOKIE } from '../src/auth/session-cookie';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture } from './support/final-close-fixture';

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

  /** 품목 X W/O(슬롯 둘 · BOM A 개당 1) — A 100 출고·투입, P1 100 실적(P2 는 비어 폐번 대상). 소모가 실적과 맞다(피처 020). */
  async function inProgress() {
    const { workOrderId, slots } = await fx.released('x_10', 100, 2);
    const lot = await fx.materialLot('A');
    await fx.consume(workOrderId, lot, 100, AT(1)).expect(201);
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
    // 자재 매칭은 출고 순서다(피처 020 FR-019).
    expect(await fx.matches(wo.workOrderId)).toEqual([[wo.slots[0].lot_id, wo.lot.lotId, 100, 'FINAL_CLOSE_ISSUE_ORDER']]);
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

  it('contracts §1 이미 최종 마감 409 ALREADY_FINALIZED · 배포 전(편성) W/O 400 STATE_LOCKED 「자재 사용을 확정할 수 없는 W/O 상태입니다」', async () => {
    const wo = await inProgress();
    expect((await fx.finalize(wo.workOrderId, FinalCloseFixture.UNDER)).status).toBe(200);
    const again = await fx.finalize(wo.workOrderId);
    expect([again.status, again.body.code, again.body.message]).toEqual([409, 'ALREADY_FINALIZED', '이미 자재 사용이 확정된 W/O입니다']);
    const planned = await fx.wip.plannedWorkOrder('x_10', 100);
    const rejected = await fx.finalize(planned, FinalCloseFixture.UNDER);
    expect([rejected.status, rejected.body.errors]).toEqual([400, [expect.objectContaining({ code: 'STATE_LOCKED', message: '자재 사용을 확정할 수 없는 W/O 상태입니다' })]]);
  });

  it('Q12·US4-2 열린 작업 세션 409 OPEN_SESSION_EXISTS — 아무것도 바뀌지 않는다', async () => {
    const open = await inProgress();
    const pop = await fx.pop(`Q12-${fx.wip.next()}`, { can_start_work: true });
    await fx.asPop(fx.http().post('/api/production/work-sessions').set('Idempotency-Key', randomUUID()), pop)
      .send({ workOrderId: Number(open.workOrderId), startedAt: AT(3) }).expect(201);
    const blocked = await fx.finalize(open.workOrderId, FinalCloseFixture.UNDER);
    expect([blocked.status, blocked.body.code, blocked.body.openSessions?.length]).toEqual([409, 'OPEN_SESSION_EXISTS', 1]);
    expect(await prisma.work_order_final_close.count({ where: { work_order_id: open.workOrderId } })).toBe(0);
    expect(await fx.relationsOf(open.workOrderId)).toEqual([]);
    expect((await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: open.workOrderId } })).status_code).toBe('IN_PROGRESS');
  });

  it('실적 정정 승인이 없어졌다 — 배포 전에 남은 승인 대기 정정 요청이 있어도 최종 마감하고 미리보기에 그 수가 없다', async () => {
    const pending = await inProgress();
    expect((await fx.close(pending.workOrderId, FinalCloseFixture.UNDER)).status).toBe(200);
    await prisma.approval_request.create({ data: {
      approval_request_no: `${fx.prefix}-${fx.run}-AP-${fx.wip.next()}`, approval_type_code: 'PRODUCTION_RESULT_CORRECT', target_type_code: 'PRODUCTION_RESULT',
      target_id: pending.resultId, requested_at: new Date(), status_code: 'PENDING', reason: '수량 정정', requested_by: fx.wip.ids.userId,
    } });
    const preview = await fx.preview(pending.workOrderId).expect(200);
    expect(preview.body).toMatchObject({ openSessionCount: 0 });
    expect(preview.body).not.toHaveProperty('pendingCorrectionCount');
    expect((await fx.finalize(pending.workOrderId)).status).toBe(200);
    expect(await prisma.work_order_final_close.count({ where: { work_order_id: pending.workOrderId } })).toBe(1);
  });

  it('Q13·FR-009 미리보기 자동 최종 마감 날짜 — 정책이 없으면 POP 마감 다음 날, 정책 0 이면 null', async () => {
    const { workOrderId } = await inProgress();
    expect((await fx.preview(workOrderId).expect(200)).body.autoFinalizeOn).toBeNull();
    expect((await fx.close(workOrderId, FinalCloseFixture.UNDER)).status).toBe(200);
    const closedAt = (await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } })).closed_at as Date;
    const local = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }).format(closedAt);
    const expected = new Date(`${local}T00:00:00.000Z`);
    expected.setUTCDate(expected.getUTCDate() + 1);
    expect((await fx.preview(workOrderId).expect(200)).body.autoFinalizeOn).toBe(expected.toISOString().slice(0, 10));
    const policy = await prisma.operation_policy.create({ data: {
      policy_code: 'WORK_ORDER_AUTO_FINALIZE_DAYS', plant_id: fx.wip.ids.plant, value_numeric: 0, effective_from: new Date('2026-01-01T00:00:00.000Z'),
    } });
    try {
      expect((await fx.preview(workOrderId).expect(200)).body.autoFinalizeOn).toBeNull();
    } finally {
      await prisma.operation_policy.delete({ where: { operation_policy_id: policy.operation_policy_id } });
    }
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
  it('W/O 진행현황(W-02-08)만 가진 계정도 미리보기를 본다 — 상세의 자재 · 마감 탭(사용자 결정 2026-12-25) · 권한이 하나도 없으면 403', async () => {
    const { workOrderId } = await fx.released('x_10', 100, 2);
    const cookieOf = async (name: string, permissions: string[]) => {
      const code = `FCF17-${fx.run}-${name}`;
      const user = await prisma.app_user.create({ data: { login_id: code, user_name: code, status_code: 'EMPLOYED' } });
      const role = await prisma.role.create({ data: { role_code: code, role_name: code } });
      await prisma.user_role.create({ data: { app_user_id: user.app_user_id, role_id: role.role_id } });
      await prisma.role_permission.createMany({ data: permissions.map((permission_code) => ({ role_id: role.role_id, permission_code })) });
      return `${SESSION_COOKIE}=${app.get(JwtService).sign({ sub: Number(user.app_user_id), typ: 'session' })}`;
    };
    const preview = `/api/production/work-orders/${workOrderId}/final-close-preview`;
    await fx.http().get(preview).set('Cookie', await cookieOf('PROGRESS', ['W-02-08'])).expect(200);
    const denied = await fx.http().get(preview).set('Cookie', await cookieOf('NONE', [])).expect(403);
    expect(denied.body.errors[0].code).toBe('PERMISSION_DENIED');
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
