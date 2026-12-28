/**
 * ERP W/O 계획 제안 조회 · 선택 확정 (e2e).
 *
 * 조회는 부작용이 없다(계획·W/O·번호·멱등 기록·오더 판 그대로). 확정은 고른 ERP W/O 하나를 한 트랜잭션으로 저장하고,
 * 같은 키 재전송·다른 키 재클릭·검토 뒤 기준 변경·본문 검증을 본다.
 * ⚠ 4M 자동 배정은 이 시험 데이터로 «규칙»만 본다(기본 매핑 → 설비·금형·라인, 라인 → 기본 위치) — 실데이터 검증이 아니다.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import Ajv2020, { ValidateFunction } from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { SESSION_COOKIE } from '../src/auth/session-cookie';
import { PrismaService } from '../src/prisma/prisma.service';

const PREFIX = 'PPR236';
const TIMEZONE = 'Asia/Ho_Chi_Minh';
const PROPOSALS = '/api/planning/production-orders:plan-proposals';
const confirmPath = (orderId: bigint | number): string => `/api/planning/production-orders/${orderId}:confirm-plan-proposal`;

function validator(pointer: string): ValidateFunction {
  const contract = JSON.parse(readFileSync(join(__dirname, '../contracts/production-02생산실행.json'), 'utf8')) as object;
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  for (const f of ['int64', 'int32', 'double', 'float', 'binary', 'password']) ajv.addFormat(f, true);
  ajv.addSchema(contract, 'https://omf-mes.invalid/contract');
  return ajv.compile({ $ref: `https://omf-mes.invalid/contract#${pointer}` });
}
const response200 = (path: string, method: string): string =>
  `/paths/${path.replace(/~/g, '~0').replace(/\//g, '~1')}/${method}/responses/200/content/application~1json/schema`;

interface Proposal {
  productionOrderId: number;
  kind: string;
  status: string;
  reasons: { code: string; category: string }[];
  remainingQty: number;
  basis: Record<string, string>;
  issues: { code: string }[];
  existingDrafts: { productionPlanId: number; versionNo: number; planNo: string; plannedQty: number }[];
  plans: {
    proposalPlanKey: string;
    planSource: string;
    productionPlanId?: number;
    planDate: string;
    proposedQty: number;
    bomId: number;
    routingId: number;
    plannedLineId: number | null;
    plannedShiftId: number | null;
    planDateSourceCode: string;
    planDateAdjustment: { originalDate: string; adjustedDate: string | null; outcomeCode: string; searchLimitDays: number; skippedDays: { date: string; reasonCode: string | null }[] };
    planDateCalendar: { date: string; statusCode: string; sourceCode: string };
    issues: { severity: string; code: string; field?: string }[];
    saved?: { versionNo: number };
    workOrders: {
      routingOperationId: number;
      predecessors: { routingOperationId: number }[];
      plannedStartAt: string;
      plannedEndAt: string;
      productionLineId: number | null;
      plannedEquipmentId: number | null;
      plannedMoldId: number | null;
      responsibleWorkerId: number | null;
      plannedShiftId: number | null;
        defaultFgLocationId: number | null;
      defaultScrapLocationId: number | null;
      issues: { severity: string; code: string; field?: string }[];
    }[];
  }[];
}

describe('ERP W/O 계획 제안 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let cookie: string;
  let strangerCookie: string;
  const id: Record<string, bigint> = {};
  const order: Record<string, bigint> = {};
  const planStart = shiftDays(localToday(), 3);
  /** 동시성 라운드가 쓰는 작성중 계획 하나짜리 오더(수량 100 · 계획 50). */
  let draftOrder: (key: string, date?: string) => Promise<{ orderId: bigint; planId: bigint }>;
  /** 작성중 계획 50 + 60 이 오더 100 을 넘는 오더. */
  let overOrder: (key: string) => Promise<{ orderId: bigint }>;
  let overRound = 0;
  /** 계획이 없는 ERP W/O(품목 IT-OK) — ERP 계획 시작일을 고른다. */
  let newOrder: (key: string, start: string) => Promise<bigint>;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    await cleanup();
  }, 120_000);

  beforeEach(async () => {
    await fixtures();
  }, 120_000);

  afterEach(cleanup);
  afterAll(async () => { await app.close(); });

  const propose = (...orderIds: (bigint | number)[]) =>
    request(app.getHttpServer()).get(PROPOSALS).query({ productionOrderIds: orderIds.map(String).join(',') }).set('Cookie', cookie);
  /** `action` 은 작성중 계획이 있는 ERP W/O 의 바탕 — 이어서(CONTINUE)면 작성중 계획을 검토한다. */
  const proposalOf = async (orderId: bigint, action?: 'CONTINUE' | 'REPLACE'): Promise<Proposal> =>
    ((await request(app.getHttpServer()).get(PROPOSALS)
      .query({ productionOrderIds: String(orderId), ...(action === undefined ? {} : { existingDraftAction: action }) })
      .set('Cookie', cookie).expect(200)).body as { items: Proposal[] }).items[0];
  const confirm = (orderId: bigint | number, body: unknown, key: string = randomUUID()) =>
    request(app.getHttpServer()).post(confirmPath(orderId)).set('Cookie', cookie).set('Idempotency-Key', key).send(body as object);

  /** 공장의 첫 교대(07:00 주간). */
  const dayShiftId = async (): Promise<number> =>
    Number((await prisma.shift.findFirstOrThrow({ where: { plant_id: id.plant, shift_code: `${PREFIX}-D` } })).shift_id);
  /** 계획마다 계획 교대를 싣는다 — 라인을 정한 계획의 확정 본문에 필요하다(사용자 2026-12-02). */
  function withPlanShift<T extends { plans: object[] }>(body: T, plannedShiftId: number): T {
    return { ...body, plans: body.plans.map((plan) => ({ ...plan, plannedShiftId })) } as T;
  }

  /** 제안을 그대로 확정 본문으로 — 보완 4M 은 제안 값, 빈 칸은 `fill` 로 채운다. */
  /** 작성중 계획이 있으면 제안의 바탕대로 고른다 — REVIEW_DRAFT 는 이어서(판 포함), NEW_PLAN 은 새로(본 작성중 계획 전부). */
  function bodyOf(proposal: Proposal, fill: Record<string, number | null> = {}) {
    const choice = proposal.existingDrafts.length === 0 ? {}
      : proposal.kind === 'REVIEW_DRAFT' ? { existingDraftAction: 'CONTINUE' }
        : { existingDraftAction: 'REPLACE', replacedDrafts: proposal.existingDrafts.map(({ productionPlanId, versionNo }) => ({ productionPlanId, versionNo })) };
    return {
      basis: proposal.basis,
      ...choice,
      plans: proposal.plans.map((plan) => ({
        proposalPlanKey: plan.proposalPlanKey,
        ...(plan.saved === undefined ? {} : { savedVersionNo: plan.saved.versionNo }),
        planDate: plan.planDate,
        planDateSourceCode: plan.planDateSourceCode,
        plannedQty: plan.proposedQty,
        bomId: plan.bomId,
        routingId: plan.routingId,
        plannedLineId: plan.plannedLineId,
        // 작성중 계획에 저장된 계획 교대 — 새 계획·라인 없는 계획은 null(사용자 2026-12-02).
        plannedShiftId: plan.plannedShiftId,
        workOrders: plan.workOrders.map((workOrder) => ({
          routingOperationId: workOrder.routingOperationId,
          productionLineId: workOrder.productionLineId ?? fill.productionLineId,
          plannedEquipmentId: workOrder.plannedEquipmentId,
          plannedMoldId: workOrder.plannedMoldId,
          plannedTimeSourceCode: 'SYSTEM' as 'SYSTEM' | 'USER',
          defaultFgLocationId: workOrder.defaultFgLocationId ?? fill.defaultFgLocationId,
          defaultScrapLocationId: workOrder.defaultScrapLocationId ?? fill.defaultScrapLocationId,
        })),
      })),
    };
  }

  describe('제안 조회', () => {
    it('ERP W/O 마다 제안을 입력 순서로 내고, 범위 밖·없는 id 는 notFound 에 담는다 — 계약 응답과 맞는다', async () => {
      const response = await propose(order.A, order.B, order.OUT, order.C, 999999999, order.A).expect(200);

      expect((response.body.items as Proposal[]).map((item) => item.productionOrderId)).toEqual([order.A, order.B, order.C].map(Number));
      expect(response.body.notFoundProductionOrderIds).toEqual([Number(order.OUT), 999999999]);
      expect(validator(response200('/planning/production-orders:plan-proposals', 'get'))(response.body)).toBe(true);
    });

    it('신규 제안은 잔량으로 새 계획 하나 — ERP 기본 BOM·Routing, 공정 순서·선행, 근무일 하루, 기본 매핑으로 4M 을 채운다(규칙 검증)', async () => {
      const proposal = await proposalOf(order.A);

      expect(proposal).toMatchObject({ kind: 'NEW_PLAN', status: 'CONFIRMABLE', reasons: [], remainingQty: 100, issues: [] });
      expect(proposal.plans).toHaveLength(1);
      const [plan] = proposal.plans;
      expect(plan).toMatchObject({
        proposalPlanKey: 'new-1', planSource: 'NEW', planDate: planStart, proposedQty: 100,
        bomId: Number(id.bomOk), routingId: Number(id.routingOk), plannedLineId: null,
      });
      expect(plan).not.toHaveProperty('productionPlanId');
      const [first, second] = plan.workOrders;
      // 근무일 하루 — 가장 이른 활성 교대(07:00, 공장 시각)부터 24시간.
      expect([first.plannedStartAt, first.plannedEndAt]).toEqual([`${planStart}T00:00:00.000Z`, `${shiftDays(planStart, 1)}T00:00:00.000Z`]);
      expect(first).toMatchObject({
        routingOperationId: Number(id.op10), predecessors: [],
        plannedEquipmentId: Number(id.eq1), plannedMoldId: Number(id.mold), productionLineId: Number(id.line),
        defaultFgLocationId: Number(id.loc2), defaultScrapLocationId: null,
        responsibleWorkerId: null, plannedShiftId: null, issues: [],
      });
      // 공정을 지정한 매핑은 그 공정에 — 금형은 첫 필요 공정에만 간다.
      expect(second).toMatchObject({
        routingOperationId: Number(id.op20), predecessors: [{ routingOperationId: Number(id.op10) }],
        plannedEquipmentId: Number(id.eq2), plannedMoldId: null, productionLineId: Number(id.line),
      });
    });

    it('구분·상태·사유 — 제안 불가(기준정보)는 BLOCKED, 라인 미지정은 INPUT, 확정 유지·취소는 변경 없음', async () => {
      const response = await propose(order.B, order.C, order.D, order.F, order.G).expect(200);
      const summary = (response.body.items as Proposal[]).map((item) => [item.kind, item.status, item.reasons, item.plans.length]);

      expect(summary).toEqual([
        ['NOT_PROPOSABLE', 'NEEDS_INPUT', [{ code: 'BOM_DEFAULT_REQUIRED', category: 'BLOCKED' }], 0],
        ['NOT_PROPOSABLE', 'NEEDS_INPUT', [{ code: 'ROUTING_REQUIRED', category: 'BLOCKED' }], 0],
        ['NEW_PLAN', 'NEEDS_INPUT', [{ code: 'WORK_ORDER_LINE_REQUIRED', category: 'INPUT' }, { code: 'WORK_ORDER_LOCATION_REQUIRED', category: 'INPUT' }], 1],
        ['KEEP_CONFIRMED', 'NO_CHANGE', [], 0],
        ['NOT_PROPOSABLE', 'NO_CHANGE', [{ code: 'ORDER_CANCELLED', category: 'BLOCKED' }], 0],
      ]);
      const lineless = (response.body.items as Proposal[])[2].plans[0].workOrders[0];
      expect(lineless.issues.map((issue) => [issue.severity, issue.code, issue.field])).toEqual([
        ['BLOCK', 'WORK_ORDER_LINE_REQUIRED', 'productionLineId'],
        ['BLOCK', 'WORK_ORDER_LOCATION_REQUIRED', 'defaultFgLocationId'],
      ]);
    });

    it('작성중 계획이 있으면 그 계획을 검토한다 — 임시 키는 저장된 id 로, 저장값을 함께 싣고 남은 수량은 제안하지 않는다', async () => {
      const proposal = await proposalOf(order.E, 'CONTINUE');

      expect(proposal).toMatchObject({ kind: 'REVIEW_DRAFT', status: 'CONFIRMABLE', remainingQty: 40 });
      expect(proposal.plans).toEqual([expect.objectContaining({
        proposalPlanKey: `plan-${id.draftE}`, planSource: 'EXISTING_DRAFT', productionPlanId: Number(id.draftE), proposedQty: 60, saved: expect.objectContaining({ versionNo: 1 }),
      })]);
    });

    it('확정 계획이 일부 있고 작성중 계획도 있으면 작성중만 제안한다 — 남는 수량(오더량 − 확정 − 작성)은 remainingQty 로만 싣는다', async () => {
      const proposal = await proposalOf(order.K, 'CONTINUE');

      expect(proposal).toMatchObject({ kind: 'REVIEW_DRAFT', remainingQty: 20 });
      expect(proposal.plans.map((plan) => [plan.planSource, plan.proposedQty])).toEqual([['EXISTING_DRAFT', 50]]);
    });

    it('계획 상태 PLANNED 는 배정 완료다 — 작성중만으로 채운 오더도 PLANNED 이고 목록 판정은 조치 필요다', async () => {
      const detail = await request(app.getHttpServer()).get(`/api/planning/production-orders/${order.M}`).set('Cookie', cookie).expect(200);

      expect(detail.body).toMatchObject({ planStatusCode: 'PLANNED', confirmedPlanQty: 0, draftPlanQty: 100, remainingQty: 0, worklistState: 'ACTION_REQUIRED' });
      expect(await proposalOf(order.M, 'CONTINUE')).toMatchObject({ kind: 'REVIEW_DRAFT', status: 'CONFIRMABLE', remainingQty: 0 });
    });

    it('부작용이 없다 — 계획·W/O·번호·멱등 기록·ERP W/O 판과 시도 기록이 그대로다', async () => {
      const before = await snapshot();
      await propose(order.A, order.B, order.C, order.D, order.E, order.F, order.G).expect(200);
      expect(await snapshot()).toEqual(before);
    });

    it('계획에 라인이 없으면 품목 기본 라인을 W/O 라인으로 제안하고 설비 라인보다 앞선다 — 연결이 없으면 지금처럼 라인을 고르라고 한다 (사용자 결정 2026-12-21)', async () => {
      const itemOf = async (orderId: bigint) => (await prisma.production_order.findUniqueOrThrow({ where: { production_order_id: orderId } })).item_id;
      const links = await Promise.all([order.A, order.D].map(async (orderId) => prisma.item_production_line.create({
        data: { plant_id: id.plant, item_id: await itemOf(orderId), production_line_id: id.line2, is_default: true },
      })));
      const lines = async () => {
        const [a, d] = (await propose(order.A, order.D).expect(200)).body.items as Proposal[];
        return {
          a: a.plans[0].workOrders.map((workOrder) => [workOrder.plannedEquipmentId, workOrder.productionLineId]),
          d: d.plans[0].workOrders.map((workOrder) => workOrder.productionLineId),
          dReasons: d.reasons.map((reason) => reason.code),
        };
      };
      try {
        const linked = await lines();
        expect(linked.a).toEqual([[Number(id.eq1), Number(id.line2)], [Number(id.eq2), Number(id.line2)]]);
        expect(linked.d).toEqual(linked.d.map(() => Number(id.line2)));
        expect(linked.dReasons).not.toContain('WORK_ORDER_LINE_REQUIRED');
      } finally {
        await prisma.item_production_line.deleteMany({ where: { item_production_line_id: { in: links.map((link) => link.item_production_line_id) } } });
      }
      const unlinked = await lines();
      expect(unlinked.a).toEqual([[Number(id.eq1), Number(id.line)], [Number(id.eq2), Number(id.line)]]);
      expect(unlinked.dReasons).toContain('WORK_ORDER_LINE_REQUIRED');
    });

    it('쓸 수 있는 Routing 은 각 ERP W/O 공장의 현지 날짜로 판정한다 — 확정과 같은 기준이다(제안·목록 모두)', async () => {
      // 두 공장의 현지 날짜는 늘 다르다(UTC+14 와 UTC-12). Routing 은 동쪽 공장의 오늘부터 유효하다.
      const response = await propose(order.TZE, order.TZW).expect(200);
      expect((response.body.items as Proposal[]).map((item) => [item.kind, item.reasons.map((reason) => reason.code)])).toEqual([
        ['NEW_PLAN', ['WORK_ORDER_LINE_REQUIRED', 'WORK_ORDER_LOCATION_REQUIRED']],
        ['NOT_PROPOSABLE', ['ROUTING_REQUIRED']],
      ]);
      const masters = async (orderId: bigint) =>
        (await request(app.getHttpServer()).get(`/api/planning/production-orders/${orderId}`).set('Cookie', cookie).expect(200)).body.masterDataReasons as unknown;
      expect(await masters(order.TZE)).toBeUndefined();
      expect(await masters(order.TZW)).toEqual(['ROUTING_REQUIRED']);
    });

    it('권한이 없으면 403', async () => {
      await request(app.getHttpServer()).get(PROPOSALS).query({ productionOrderIds: String(order.A) }).set('Cookie', strangerCookie).expect(403);
    });
  });

  describe('선택 확정', () => {
    it('제안과 보완 4M 으로 계획을 확정하고 공정별 W/O·의존을 만든다 — 교대를 고르면 그 교대 시각(자정 넘기면 다음 날)', async () => {
      const proposal = await proposalOf(order.A);
      const body = bodyOf(proposal);
      Object.assign(body.plans[0].workOrders[0], { plannedShiftId: Number(id.nightShift), responsibleWorkerId: Number(id.worker) });
      const response = await confirm(order.A, body).expect(200);

      expect(validator(response200('/planning/production-orders/{productionOrderId}:confirm-plan-proposal', 'post'))(response.body)).toBe(true);
      expect(response.body).toMatchObject({ productionOrderId: Number(order.A), outcome: 'CONFIRMED' });
      const [planResult] = response.body.plans as { proposalPlanKey: string; productionPlanId: number; statusCode: string; workOrders: { workOrderId: number; routingOperationId: number }[] }[];
      expect(planResult).toMatchObject({ proposalPlanKey: 'new-1', statusCode: 'CONFIRMED' });

      const plan = await prisma.production_plan.findUniqueOrThrow({ where: { production_plan_id: BigInt(planResult.productionPlanId) } });
      expect(plan).toMatchObject({ status_code: 'CONFIRMED', bom_id: id.bomOk, routing_id: id.routingOk });
      expect(Number(plan.planned_qty)).toBe(100);
      const workOrders = await prisma.work_order.findMany({ where: { production_plan_id: plan.production_plan_id }, orderBy: { routing_operation: { operation_seq: 'asc' } } });
      expect(workOrders.map((row) => Number(row.work_order_id))).toEqual(planResult.workOrders.map((row) => row.workOrderId));
      expect(workOrders[0]).toMatchObject({
        production_line_id: id.line, planned_equipment_id: id.eq1, planned_mold_id: id.mold, responsible_worker_id: id.worker, planned_shift_id: id.nightShift,
        default_wip_location_id: null, default_fg_location_id: id.loc2, default_scrap_location_id: null,
      });
      // 야간 19:00~07:00(공장 시각 +07:00).
      expect([workOrders[0].planned_start_at?.toISOString(), workOrders[0].planned_end_at?.toISOString()])
        .toEqual([`${planStart}T12:00:00.000Z`, `${shiftDays(planStart, 1)}T00:00:00.000Z`]);
      expect(workOrders[1]).toMatchObject({ planned_equipment_id: id.eq2, planned_shift_id: null, responsible_worker_id: null });
      expect(workOrders[1].planned_start_at?.toISOString()).toBe(`${planStart}T00:00:00.000Z`);
      expect(await prisma.work_order_dependency.count({ where: { successor_work_order_id: workOrders[1].work_order_id } })).toBe(1);
    });

    it('같은 키 재전송은 처음 응답 그대로이고 아무것도 더 만들지 않는다', async () => {
      const firstBody = bodyOf(await proposalOf(order.A));
      const firstKey = randomUUID();
      const firstResponse = (await confirm(order.A, firstBody, firstKey).expect(200)).body;
      const before = await snapshot();
      const again = await confirm(order.A, firstBody, firstKey).expect(200);
      expect(again.body).toEqual(firstResponse);
      expect(await snapshot()).toEqual(before);
    });

    it('다른 키로 다시 누르면 저장하지 않고 ALREADY_PROCESSED 와 기존 결과다', async () => {
      const firstBody = bodyOf(await proposalOf(order.A));
      const firstResponse = (await confirm(order.A, firstBody).expect(200)).body;
      const { plans, workOrders, counters } = await snapshot();
      const again = await confirm(order.A, firstBody).expect(200);

      expect(again.body).toEqual({ ...firstResponse, outcome: 'ALREADY_PROCESSED', plans: (firstResponse.plans as Record<string, unknown>[]).map(({ proposalPlanKey: _, splitFromPlanKey: __, ...plan }) => plan) });
      expect(await snapshot()).toMatchObject({ plans, workOrders, counters });
    });

    it('검토한 뒤 ERP W/O 수량이 바뀌면 409 PROPOSAL_CHANGED 와 지금 제안이고 저장하지 않는다', async () => {
      const body = bodyOf(await proposalOf(order.H));
      await prisma.production_order.update({ where: { production_order_id: order.H }, data: { order_qty: 80, version_no: { increment: 1 } } });

      const response = await confirm(order.H, body).expect(409);
      expect(response.body).toMatchObject({ code: 'PROPOSAL_CHANGED', proposalChanges: [{ basis: 'productionOrder', message: expect.stringContaining('80') }] });
      expect(response.body.currentProposal).toMatchObject({ productionOrderId: Number(order.H), remainingQty: 80 });
      expect(validator('/components/schemas/ProductionConflictResponse')(response.body)).toBe(true);
      expect(await prisma.production_plan.count({ where: { production_order_id: order.H } })).toBe(0);
    });

    it('검토한 뒤 작성중 계획이 고쳐지면 409(plans) — 다시 조회해 확정하면 그 작성중 계획이 확정된다', async () => {
      const stale = bodyOf(await proposalOf(order.E, 'CONTINUE'));
      await request(app.getHttpServer())
        .put(`/api/planning/production-plans/${id.draftE}`)
        .set('Cookie', cookie).set('Idempotency-Key', randomUUID()).set('If-Match', '1')
        .send({ plannedQty: 50 })
        .expect(200);

      const changed = await confirm(order.E, stale).expect(409);
      expect(changed.body.proposalChanges.map((change: { basis: string }) => change.basis)).toEqual(['plans']);

      const fresh = await confirm(order.E, bodyOf(await proposalOf(order.E, 'CONTINUE'))).expect(200);
      expect(fresh.body.plans).toEqual([expect.objectContaining({ proposalPlanKey: `plan-${id.draftE}`, productionPlanId: Number(id.draftE), statusCode: 'CONFIRMED' })]);
      expect(await prisma.production_plan.count({ where: { production_order_id: order.E } })).toBe(1);
    });

    it('본문은 수기 등록·확정과 같은 규칙으로 검증한다 — 오류를 모아 본문 경로로 내고, 저장하지 않고 번호도 쓰지 않는다', async () => {
      const proposal = await proposalOf(order.J);
      const body = bodyOf(proposal);
      body.plans[0].bomId = Number(id.bomOld);
      Object.assign(body.plans[0].workOrders[0], { productionLineId: Number(id.foreignLine), defaultFgLocationId: Number(id.materialLoc), plannedEquipmentId: Number(id.eqDown) });
      const before = await snapshot();

      const response = await confirm(order.J, body).expect(400);
      expect(response.body.errors).toEqual(expect.arrayContaining([
        expect.objectContaining({ field: 'plans[0].bomId', code: 'BOM_NOT_DEFAULT' }),
        expect.objectContaining({ field: 'plans[0].workOrders[0].productionLineId', code: 'LINE_PLANT_MISMATCH' }),
        expect.objectContaining({ field: 'plans[0].workOrders[0].defaultFgLocationId', code: 'LOCATION_INVALID' }),
        expect.objectContaining({ field: 'plans[0].workOrders[0].plannedEquipmentId', code: 'EQUIPMENT_NOT_IN_SERVICE' }),
      ]));
      expect(await snapshot()).toEqual(before);
    });

    it.each([
      ['공정이 빠지면 plans[0].workOrders', (body: ReturnType<typeof bodyOf>) => { body.plans[0].workOrders.pop(); }, 'plans[0].workOrders', 'INVALID'],
      ['같은 키가 둘이면 plans[1].proposalPlanKey', (body: ReturnType<typeof bodyOf>) => { body.plans.push({ ...body.plans[0] }); }, 'plans[1].proposalPlanKey', 'DUPLICATE_PLAN_KEY'],
      ['다른 ERP W/O 의 계획을 실으면 plans[0].proposalPlanKey', (body: ReturnType<typeof bodyOf>) => { body.plans[0].proposalPlanKey = `plan-${id.draftE}`; }, 'plans[0].proposalPlanKey', 'INVALID'],
      ['나누기 전 키가 본문에 없으면 plans[0].splitFromPlanKey', (body: ReturnType<typeof bodyOf>) => { Object.assign(body.plans[0], { splitFromPlanKey: 'new-9' }); }, 'plans[0].splitFromPlanKey', 'INVALID'],
      ['수량이 ERP W/O 를 넘으면 plans[0].plannedQty', (body: ReturnType<typeof bodyOf>) => { body.plans[0].plannedQty = 101; }, 'plans[0].plannedQty', 'PLAN_QTY_EXCEEDS_ORDER'],
      ['계획일이 공장 현지 오늘보다 앞이면 plans[0].planDate', (body: ReturnType<typeof bodyOf>) => { body.plans[0].planDate = shiftDays(localToday(), -1); }, 'plans[0].planDate', 'RANGE'],
      ['필수 4M 이 없으면 계약 검사가 막는다', (body: ReturnType<typeof bodyOf>) => { delete (body.plans[0].workOrders[0] as { productionLineId?: number }).productionLineId; }, 'plans[0].workOrders[0].productionLineId', 'REQUIRED'],
    ])('%s 400', async (_, mutate, field, code) => {
      const body = bodyOf(await proposalOf(order.J));
      mutate(body);
      const response = await confirm(order.J, body).expect(400);
      expect(response.body.errors).toEqual(expect.arrayContaining([expect.objectContaining({ field, code })]));
      expect(await prisma.production_plan.count({ where: { production_order_id: order.J } })).toBe(0);
    });

    it('보완 필요(라인 미지정)는 확정 본문에 라인·기본 위치를 채우면 확정된다', async () => {
      const fill = { productionLineId: Number(id.line), defaultFgLocationId: Number(id.loc2), defaultScrapLocationId: Number(id.loc3) };
      const response = await confirm(order.D, bodyOf(await proposalOf(order.D), fill)).expect(200);

      expect(response.body).toMatchObject({ outcome: 'CONFIRMED' });
      const [workOrder] = await prisma.work_order.findMany({ where: { production_plan: { production_order_id: order.D } } });
      expect(workOrder).toMatchObject({ production_line_id: id.line, default_wip_location_id: null, planned_equipment_id: null });
    });

    it('수량을 줄여 확정하면 나머지는 잔량으로 남고, 다음 제안이 그 잔량으로 새 계획을 낸다', async () => {
      const body = bodyOf(await proposalOf(order.L));
      body.plans[0].plannedQty = 70;
      await confirm(order.L, body).expect(200);

      const next = await proposalOf(order.L);
      expect(next).toMatchObject({ kind: 'NEW_PLAN', remainingQty: 30 });
      expect(next.plans.map((plan) => [plan.proposalPlanKey, plan.proposedQty])).toEqual([['new-1', 30]]);
      const detail = await request(app.getHttpServer()).get(`/api/planning/production-orders/${order.L}`).set('Cookie', cookie).expect(200);
      expect(detail.body).toMatchObject({ planStatusCode: 'PARTIAL', confirmedPlanQty: 70, remainingQty: 30 });
    });

    it('다른 키로 동시에 두 번 눌러도 계획은 하나다 — 늦은 쪽은 ALREADY_PROCESSED', async () => {
      const body = bodyOf(await proposalOf(order.H));
      const responses = await Promise.all([confirm(order.H, body), confirm(order.H, body)]);

      expect(responses.map((response) => response.status)).toEqual([200, 200]);
      expect(responses.map((response) => response.body.outcome as string).sort()).toEqual(['ALREADY_PROCESSED', 'CONFIRMED']);
      expect(await prisma.production_plan.count({ where: { production_order_id: order.H } })).toBe(1);
    });

    it('계획 라인과 다른 라인의 설비는 제안이 EQUIPMENT_LINE_MISMATCH(보완 필요)로 내고, 그대로 확정하면 같은 판정·같은 칸으로 400 이다', async () => {
      const proposal = await proposalOf(order.N, 'CONTINUE');
      expect(proposal).toMatchObject({ kind: 'REVIEW_DRAFT', status: 'NEEDS_INPUT', reasons: [{ code: 'EQUIPMENT_LINE_MISMATCH', category: 'INPUT' }] });
      expect(proposal.plans[0].workOrders.map((workOrder) => workOrder.issues.filter((issue) => issue.severity === 'BLOCK').map((issue) => [issue.code, issue.field])))
        .toEqual([[['EQUIPMENT_LINE_MISMATCH', 'plannedEquipmentId']], [['EQUIPMENT_LINE_MISMATCH', 'plannedEquipmentId']]]);

      // 라인을 정한 계획이라 계획 교대를 함께 싣는다(사용자 2026-12-02).
      const day = await dayShiftId();
      // 작성중 계획이 이미 그 칸(라인·날·교대)에 앉아 있다 — 자기 자신은 겹침이 아니다.
      await prisma.production_plan.updateMany({ where: { production_order_id: order.N }, data: { planned_shift_id: BigInt(day) } });
      const rejected = await confirm(order.N, withPlanShift(bodyOf(proposal), day)).expect(400);
      expect(rejected.body.errors.map((error: { field: string; code: string }) => [error.field, error.code])).toEqual([
        ['plans[0].workOrders[0].plannedEquipmentId', 'EQUIPMENT_LINE_MISMATCH'],
        ['plans[0].workOrders[1].plannedEquipmentId', 'EQUIPMENT_LINE_MISMATCH'],
      ]);

      // 화면에서 설비를 비우면(보완) 확정된다.
      const fixed = withPlanShift(bodyOf(proposal), day);
      fixed.plans[0].workOrders.forEach((workOrder) => { workOrder.plannedEquipmentId = null; });
      await confirm(order.N, fixed).expect(200);

      // 본문의 계획 교대가 저장되고, 라인 없는 계획에는 교대가 없다.
      const savedPlan = await prisma.production_plan.findFirstOrThrow({ where: { production_order_id: order.N } });
      expect([savedPlan.status_code, Number(savedPlan.planned_line_id), Number(savedPlan.planned_shift_id)]).toEqual(['CONFIRMED', Number(id.line2), day]);
      expect(await prisma.production_plan.count({
        where: { production_order: { production_order_no: { startsWith: PREFIX } }, planned_line_id: null, planned_shift_id: { not: null } },
      })).toBe(0);
    });

    it('계획 제안이 공정에 고른 교대가 계획 교대보다 먼저다 — 고르지 않은 공정의 W/O 는 교대도 시각도 계획의 교대를 따른다(사용자 2026-12-02)', async () => {
      const day = await dayShiftId();
      const body = withPlanShift(bodyOf(await proposalOf(order.N, 'CONTINUE')), day);
      body.plans[0].workOrders.forEach((workOrder) => { workOrder.plannedEquipmentId = null; });
      Object.assign(body.plans[0].workOrders[0], { plannedShiftId: Number(id.nightShift) });

      // 재검증이 확정할 값을 미리 낸다 — 계획 교대, 그리고 공정마다 정해진 시각.
      const checked = await request(app.getHttpServer()).post(`/api/planning/production-orders/${order.N}:revalidate-plan-proposal`).set('Cookie', cookie).send(body).expect(200);
      expect(checked.body).toMatchObject({ confirmable: true, errors: [] });
      expect(checked.body.plans[0].plannedShiftId).toBe(day);
      const times = [
        [`${planStart}T12:00:00.000Z`, `${shiftDays(planStart, 1)}T00:00:00.000Z`], // 야간 19:00~07:00(+07:00)
        [`${planStart}T00:00:00.000Z`, `${planStart}T12:00:00.000Z`], // 주간 07:00~19:00 — 근무일 하루(24시간)가 아니다
      ];
      expect(checked.body.plans[0].workOrders.map((workOrder: { plannedStartAt: string; plannedEndAt: string }) => [workOrder.plannedStartAt, workOrder.plannedEndAt])).toEqual(times);

      await confirm(order.N, body).expect(200);
      const plan = await prisma.production_plan.findFirstOrThrow({ where: { production_order_id: order.N } });
      expect(Number(plan.planned_shift_id)).toBe(day);
      const workOrders = await prisma.work_order.findMany({ where: { production_plan_id: plan.production_plan_id }, orderBy: { routing_operation: { operation_seq: 'asc' } } });
      // 숫자로 견준다 — bigint 그대로면 실패 문구를 jest 일꾼이 옮기지 못한다.
      expect(workOrders.map((workOrder) => Number(workOrder.planned_shift_id))).toEqual([Number(id.nightShift), day]);
      expect(workOrders.map((workOrder) => [workOrder.planned_start_at?.toISOString(), workOrder.planned_end_at?.toISOString()])).toEqual(times);
    });

    it('라인을 정한 계획에 교대가 없으면 확정은 400 REQUIRED 이고 재검증도 같은 칸을 낸다 — 라인 없이 교대만·사용 중지 교대는 INVALID(사용자 2026-12-02)', async () => {
      const day = await dayShiftId();
      const stopped = Number((await prisma.shift.create({ data: {
        plant_id: id.plant, shift_code: `${PREFIX}-X`, shift_name: '폐지', start_time: new Date('1970-01-01T05:00:00.000Z'), end_time: new Date('1970-01-01T13:00:00.000Z'), is_active: false,
      } })).shift_id);
      const base = bodyOf(await proposalOf(order.N, 'CONTINUE'));
      base.plans[0].workOrders.forEach((workOrder) => { workOrder.plannedEquipmentId = null; });
      const errorsOf = (response: { body: { errors: { field?: string; code: string }[] } }) => response.body.errors.map((error) => [error.field, error.code]);
      const revalidate = (body: unknown) => request(app.getHttpServer()).post(`/api/planning/production-orders/${order.N}:revalidate-plan-proposal`).set('Cookie', cookie).send(body as object);

      for (const [body, code] of [
        [base, 'REQUIRED'],
        [withPlanShift(base, stopped), 'INVALID'],
        [{ ...base, plans: [{ ...base.plans[0], plannedLineId: null, plannedShiftId: day }] }, 'INVALID'],
      ] as const) {
        expect(errorsOf(await confirm(order.N, body).expect(400))).toEqual([['plans[0].plannedShiftId', code]]);
        const checked = await revalidate(body).expect(200);
        expect([checked.body.confirmable, errorsOf(checked)]).toEqual([false, [['plans[0].plannedShiftId', code]]]);
      }
      expect(await prisma.production_plan.findFirstOrThrow({ where: { production_order_id: order.N } })).toMatchObject({ status_code: 'DRAFT', version_no: 1 });
    });

    it('계획 교대는 Routing 공정들에, 공정이 고른 교대는 그 공정에 쓰는 교대여야 한다 — 유형 교대가 있으면 그것만, 없으면 공통 교대 (사용자 결정 2026-12-16)', async () => {
      // 픽스처 공정 10 은 MOLDING, 20 은 PRODUCTION 이다. MOLDING 에만 유형 교대를 둔다 — PRODUCTION 은 공통 교대를 쓴다.
      const typed = async (code: string, processTypeCode: string) => Number((await prisma.shift.create({ data: {
        plant_id: id.plant, shift_code: `${PREFIX}-${code}`, shift_name: code, process_type_code: processTypeCode,
        start_time: new Date('1970-01-01T09:00:00.000Z'), end_time: new Date('1970-01-01T17:00:00.000Z'),
      } })).shift_id);
      const [day, molding, assembly] = [await dayShiftId(), await typed('MLD', 'MOLDING'), await typed('ASM', 'ASSEMBLY')];
      const base = bodyOf(await proposalOf(order.N, 'CONTINUE'));
      base.plans[0].workOrders.forEach((workOrder) => { workOrder.plannedEquipmentId = null; });
      const withShifts = (plan: number, workOrders: (number | null)[]) => {
        const body = withPlanShift(base, plan);
        return { ...body, plans: [{ ...body.plans[0], workOrders: body.plans[0].workOrders.map((workOrder, at) => ({ ...workOrder, plannedShiftId: workOrders[at] ?? null })) }] };
      };
      const errorsOf = (response: { body: { errors: { field?: string; code: string }[] } }) => response.body.errors.map((error) => [error.field, error.code]);
      const revalidate = (body: unknown) => request(app.getHttpServer()).post(`/api/planning/production-orders/${order.N}:revalidate-plan-proposal`).set('Cookie', cookie).send(body as object);

      for (const [body, field] of [
        [withShifts(assembly, []), 'plans[0].plannedShiftId'],
        [withShifts(day, [day]), 'plans[0].workOrders[0].plannedShiftId'],
        [withShifts(day, [null, molding]), 'plans[0].workOrders[1].plannedShiftId'],
      ] as const) {
        expect(errorsOf(await confirm(order.N, body).expect(400))).toEqual([[field, 'INVALID']]);
        const checked = await revalidate(body).expect(200);
        expect([checked.body.confirmable, errorsOf(checked)]).toEqual([false, [[field, 'INVALID']]]);
      }
      await confirm(order.N, withShifts(day, [molding, day])).expect(200);
      const plan = await prisma.production_plan.findFirstOrThrow({ where: { production_order_id: order.N } });
      const workOrders = await prisma.work_order.findMany({ where: { production_plan_id: plan.production_plan_id }, orderBy: { work_order_id: 'asc' } });
      expect([Number(plan.planned_shift_id), ...workOrders.map((workOrder) => Number(workOrder.planned_shift_id))]).toEqual([day, molding, day]);
    });

    it('작성중 계획에 저장된 교대는 그 뒤 사용 중지됐어도 그대로 확정된다 — 사용 중지 교대로 «바꾸는» 것만 막는다(사용자 2026-12-02)', async () => {
      const stopped = await prisma.shift.create({ data: {
        plant_id: id.plant, shift_code: `${PREFIX}-X`, shift_name: '폐지', start_time: new Date('1970-01-01T05:00:00.000Z'), end_time: new Date('1970-01-01T13:00:00.000Z'), is_active: false,
      } });
      await prisma.production_plan.updateMany({ where: { production_order_id: order.N }, data: { planned_shift_id: stopped.shift_id } });
      const body = withPlanShift(bodyOf(await proposalOf(order.N, 'CONTINUE')), Number(stopped.shift_id));
      body.plans[0].workOrders.forEach((workOrder) => { workOrder.plannedEquipmentId = null; });
      await confirm(order.N, body).expect(200);

      const plan = await prisma.production_plan.findFirstOrThrow({ where: { production_order_id: order.N } });
      expect([plan.status_code, Number(plan.planned_shift_id)]).toEqual(['CONFIRMED', Number(stopped.shift_id)]);
      const workOrders = await prisma.work_order.findMany({ where: { production_plan_id: plan.production_plan_id } });
      // 그 교대의 시각(05:00~13:00 · +07:00)을 그대로 쓴다.
      expect(workOrders.map((workOrder) => [Number(workOrder.planned_shift_id), workOrder.planned_start_at?.toISOString(), workOrder.planned_end_at?.toISOString()]))
        .toEqual(workOrders.map(() => [Number(stopped.shift_id), `${shiftDays(planStart, -1)}T22:00:00.000Z`, `${planStart}T06:00:00.000Z`]));
    });

    it('제안 조회에 작성중 계획의 교대가 온다 — 공정 W/O 의 제안 시각도 그 교대이고, 제안 그대로 확정된다(사용자 2026-12-02)', async () => {
      await prisma.production_plan.updateMany({ where: { production_order_id: order.N }, data: { planned_shift_id: id.nightShift } });
      const response = await propose(order.N).query({ existingDraftAction: 'CONTINUE' }).expect(200);
      expect(validator(response200('/planning/production-orders:plan-proposals', 'get'))(response.body)).toBe(true);
      const [proposal] = (response.body as { items: Proposal[] }).items;
      expect(proposal.plans[0]).toMatchObject({ planSource: 'EXISTING_DRAFT', plannedLineId: Number(id.line2), plannedShiftId: Number(id.nightShift) });
      // 그 칸에는 자기 자신뿐이다 — 겹침 사유가 없다.
      expect(proposal.reasons.map((reason) => reason.code)).not.toContain('LINE_SHIFT_OCCUPIED');
      // 공정의 교대는 제안하지 않는다(null) — 시각은 계획 교대(야간 19:00~07:00 · +07:00)다.
      const night = [`${planStart}T12:00:00.000Z`, `${shiftDays(planStart, 1)}T00:00:00.000Z`];
      expect(proposal.plans[0].workOrders.map((workOrder) => [workOrder.plannedShiftId, workOrder.plannedStartAt, workOrder.plannedEndAt]))
        .toEqual(proposal.plans[0].workOrders.map(() => [null, ...night]));
      // 새 계획 제안은 라인이 없어 교대도 없다.
      expect((await proposalOf(order.A)).plans[0]).toMatchObject({ planSource: 'NEW', plannedLineId: null, plannedShiftId: null });

      const body = bodyOf(proposal);
      body.plans[0].workOrders.forEach((workOrder) => { workOrder.plannedEquipmentId = null; });
      await confirm(order.N, body).expect(200);
      const plan = await prisma.production_plan.findFirstOrThrow({ where: { production_order_id: order.N } });
      const workOrders = await prisma.work_order.findMany({ where: { production_plan_id: plan.production_plan_id } });
      expect([Number(plan.planned_shift_id), ...workOrders.map((workOrder) => Number(workOrder.planned_shift_id))]).toEqual(Array.from({ length: workOrders.length + 1 }, () => Number(id.nightShift)));
      expect(workOrders.map((workOrder) => [workOrder.planned_start_at?.toISOString(), workOrder.planned_end_at?.toISOString()])).toEqual(workOrders.map(() => night));
    });

    it('칸이 찬 작성중 계획은 제안에 LINE_SHIFT_OCCUPIED(보완 필요)가 실린다 — 빈 칸을 대신 고르지 않고, 교대를 바꿔 보내면 확정된다(사용자 2026-12-02)', async () => {
      const day = await dayShiftId();
      // 다른 ERP W/O 의 작성중 계획이 같은 라인·같은 날·주간 칸에 먼저 있다.
      await prisma.production_plan.updateMany({ where: { production_order_id: order.M }, data: { planned_line_id: id.line2, planned_shift_id: BigInt(day) } });
      await prisma.production_plan.updateMany({ where: { production_order_id: order.N }, data: { planned_shift_id: BigInt(day) } });
      const holder = await prisma.production_plan.findFirstOrThrow({ where: { production_order_id: order.M } });

      const proposal = await proposalOf(order.N, 'CONTINUE');
      expect(proposal.status).toBe('NEEDS_INPUT');
      expect(proposal.reasons).toContainEqual({ code: 'LINE_SHIFT_OCCUPIED', category: 'INPUT' });
      const occupied = proposal.plans[0].issues.filter((issue) => issue.code === 'LINE_SHIFT_OCCUPIED') as { severity: string; field?: string; message?: string }[];
      expect(occupied).toMatchObject([{ severity: 'BLOCK', field: 'plannedShiftId' }]);
      expect(occupied[0].message).toContain(holder.plan_no);
      // 교대를 대신 고르지 않는다 — 저장값 그대로다.
      expect(proposal.plans[0].plannedShiftId).toBe(day);
      // 먼저 있던 쪽(M)의 제안에도 같은 사유가 실린다 — 둘 다 살아 있는 계획이다.
      expect((await proposalOf(order.M, 'CONTINUE')).reasons).toContainEqual({ code: 'LINE_SHIFT_OCCUPIED', category: 'INPUT' });
      // 칸은 라인·날·교대다 — 날이 다르면 겹침이 아니고, 취소된 ERP W/O 의 계획은 칸을 차지하지 않는다.
      const occupiedNow = async (): Promise<boolean> => (await proposalOf(order.N, 'CONTINUE')).reasons.some((reason) => reason.code === 'LINE_SHIFT_OCCUPIED');
      const holderDate = (date: string) => prisma.production_plan.update({ where: { production_plan_id: holder.production_plan_id }, data: { plan_date: new Date(`${date}T00:00:00.000Z`) } });
      await holderDate(shiftDays(planStart, 1));
      expect(await occupiedNow()).toBe(false);
      await holderDate(planStart);
      expect(await occupiedNow()).toBe(true);
      await prisma.production_order.update({ where: { production_order_id: order.M }, data: { status_code: 'CANCELLED' } });
      expect(await occupiedNow()).toBe(false);
      await prisma.production_order.update({ where: { production_order_id: order.M }, data: { status_code: 'RECEIVED' } });

      const body = withPlanShift(bodyOf(proposal), Number(id.nightShift));
      body.plans[0].workOrders.forEach((workOrder) => { workOrder.plannedEquipmentId = null; });
      await confirm(order.N, body).expect(200);
    });

    it('한 요청의 두 계획이 같은 칸이면 확정은 409 LINE_SHIFT_OCCUPIED(meta.otherField), 재검증은 둘째 계획의 교대 칸 오류다(사용자 2026-12-02)', async () => {
      const day = await dayShiftId();
      const { production_plan_id: planId } = await prisma.production_plan.findFirstOrThrow({ where: { production_order_id: order.N } });
      const body = withPlanShift(bodyOf(await proposalOf(order.N, 'CONTINUE')), day);
      body.plans[0].workOrders.forEach((workOrder) => { workOrder.plannedEquipmentId = null; });
      // 작성중 계획(100)을 60 + 40 으로 나눈다 — 같은 라인·같은 날·같은 교대.
      body.plans[0].plannedQty = 60;
      body.plans.push({ ...body.plans[0], proposalPlanKey: 'new-1', planDateSourceCode: 'USER', plannedQty: 40, savedVersionNo: undefined, splitFromPlanKey: `plan-${planId}` } as (typeof body.plans)[number]);

      const refused = await confirm(order.N, body).expect(409);
      expect(refused.body).toMatchObject({ code: 'LINE_SHIFT_OCCUPIED' });
      expect(refused.body).not.toHaveProperty('conflictCause');
      expect(refused.body.meta).toEqual({
        field: 'plans[1].plannedShiftId', otherField: 'plans[0].plannedShiftId', productionLineId: Number(id.line2), planDate: planStart, shiftId: day,
      });
      const checked = await request(app.getHttpServer()).post(`/api/planning/production-orders/${order.N}:revalidate-plan-proposal`).set('Cookie', cookie).send(body).expect(200);
      expect(checked.body.confirmable).toBe(false);
      expect(checked.body.errors.map((error: { field?: string; code: string }) => [error.field, error.code])).toEqual([['plans[1].plannedShiftId', 'LINE_SHIFT_OCCUPIED']]);

      // 둘째 계획의 교대를 야간으로 바꾸면 둘 다 확정된다.
      Object.assign(body.plans[1], { plannedShiftId: Number(id.nightShift) });
      await confirm(order.N, body).expect(200);
      const plans = await prisma.production_plan.findMany({ where: { production_order_id: order.N }, orderBy: { production_plan_id: 'asc' } });
      expect(plans.map((plan) => [plan.status_code, Number(plan.planned_qty), Number(plan.planned_shift_id)])).toEqual([['CONFIRMED', 60, day], ['CONFIRMED', 40, Number(id.nightShift)]]);
    });

    it('계획 제안 확정도 한 칸에 계획 하나를 지킨다 — 그 라인·날·교대에 다른 계획이 있으면 409 LINE_SHIFT_OCCUPIED(사용자 2026-12-02)', async () => {
      const day = await prisma.shift.findFirstOrThrow({ where: { plant_id: id.plant, shift_code: `${PREFIX}-D` } });
      // 다른 ERP W/O 의 작성중 계획이 같은 라인·같은 날·첫 교대 칸에 먼저 있다.
      const holder = await prisma.production_plan.findFirstOrThrow({ where: { production_order_id: order.M } });
      await prisma.production_plan.update({
        where: { production_plan_id: holder.production_plan_id }, data: { planned_line_id: id.line2, planned_shift_id: day.shift_id },
      });
      const body = withPlanShift(bodyOf(await proposalOf(order.N, 'CONTINUE')), Number(day.shift_id));
      body.plans[0].workOrders.forEach((workOrder) => { workOrder.plannedEquipmentId = null; });

      const refused = await confirm(order.N, body).expect(409);
      expect(refused.body).toMatchObject({ code: 'LINE_SHIFT_OCCUPIED', meta: {
        field: 'plans[0].plannedShiftId', productionLineId: Number(id.line2), planDate: planStart, shiftId: Number(day.shift_id),
        productionPlanId: Number(holder.production_plan_id), planNo: holder.plan_no,
      } });
      // 재검증은 같은 것을 고를 칸(계획 교대)의 오류로 낸다.
      const checked = await request(app.getHttpServer()).post(`/api/planning/production-orders/${order.N}:revalidate-plan-proposal`).set('Cookie', cookie).send(body).expect(200);
      expect(checked.body.errors.map((error: { field?: string; code: string }) => [error.field, error.code])).toEqual([['plans[0].plannedShiftId', 'LINE_SHIFT_OCCUPIED']]);
      // 저장하지 않았다 — 계획은 작성중 그대로이고 W/O 가 서지 않았다.
      expect(await prisma.production_plan.findFirstOrThrow({ where: { production_order_id: order.N } })).toMatchObject({ status_code: 'DRAFT', planned_shift_id: null });
      expect(await prisma.work_order.count({ where: { production_plan: { production_order_id: order.N } } })).toBe(0);
    });

    it('과거 라인 기본 WIP 위치가 자재창고여도 제안과 확정을 막지 않는다', async () => {
      const proposal = await proposalOf(order.P);
      expect(proposal).toMatchObject({ status: 'CONFIRMABLE', reasons: [] });
      expect(proposal.plans[0].workOrders[0]).not.toHaveProperty('defaultWipLocationId');
      await confirm(order.P, bodyOf(proposal)).expect(200);
    });

    it.each([
      ['bom', '기본 BOM 판이 바뀌면', async () => {
        await prisma.bom.update({ where: { bom_id: id.bomChg }, data: { is_default: false } });
        await prisma.bom.create({ data: {
          parent_item_id: id.itemChg, bom_code: `${PREFIX}-BOM-${id.itemChg}`, bom_version: 2, status_code: 'CONFIRMED', is_default: true,
          effective_from: new Date('2026-01-01T00:00:00.000Z'), base_qty: 1, base_uom_id: id.uom,
        } });
      }],
      ['routing', '공정의 설비 필요 여부가 바뀌면(판을 올리지 않아도)', async () => {
        await prisma.routing_operation.updateMany({ where: { routing_id: id.routingChg }, data: { equipment_required: true } });
      }],
      ['resources', '기본 매핑이 생기면', async () => {
        await prisma.item_resource_map.create({ data: { plant_id: id.plant, item_id: id.itemChg, equipment_id: id.eq1, is_default: true } });
      }],
      ['resources', '품목 기본 라인이 생기면', async () => {
        await prisma.item_production_line.create({ data: { plant_id: id.plant, item_id: id.itemChg, production_line_id: id.line2, is_default: true } });
      }],
    ])('검토한 뒤 %s 기준이 바뀌면 409 — %s', async (basis, _, change) => {
      const body = bodyOf(await proposalOf(order.R), { productionLineId: Number(id.line), defaultFgLocationId: Number(id.loc2), defaultScrapLocationId: Number(id.loc3) });
      await change();
      const response = await confirm(order.R, body).expect(409);
      expect(response.body.proposalChanges.map((item: { basis: string }) => item.basis)).toEqual([basis]);
      expect(await prisma.production_plan.count({ where: { production_order_id: order.R } })).toBe(0);
    });

    it('수시로 바뀌는 칸은 409 를 내지 않는다 — 금형 타수·설비 교정 기한과 그 판, 확정 계획 W/O 의 진행 상태', async () => {
      const body = bodyOf(await proposalOf(order.K, 'CONTINUE'));
      await prisma.mold.update({ where: { mold_id: id.mold }, data: { current_shot_count: { increment: 500 }, version_no: { increment: 1 } } });
      await prisma.equipment.update({ where: { equipment_id: id.eq1 }, data: { calibration_due_date: new Date('2030-01-01T00:00:00.000Z'), version_no: { increment: 1 } } });
      await prisma.work_order.update({ where: { work_order_id: id.workOrderK1 }, data: { status_code: 'RELEASED', released_at: new Date() } });

      await confirm(order.K, body).expect(200);
    });

    it('제안 확정과 계획 수정·확정이 동시에 와도 5xx 가 없고 결과가 한쪽으로 맞는다 — 여러 라운드', async () => {
      for (let round = 0; round < 6; round += 1) {
        const { orderId, planId } = await draftOrder(`RACE${round}`, shiftDays(planStart, round));
        const body = bodyOf(await proposalOf(orderId, 'CONTINUE'));
        const rival = round % 2 === 0
          ? request(app.getHttpServer()).put(`/api/planning/production-plans/${planId}`).set('Cookie', cookie).set('Idempotency-Key', randomUUID()).set('If-Match', '1').send({ plannedQty: 40 })
          : request(app.getHttpServer()).post(`/api/planning/production-plans/${planId}:confirm`).set('Cookie', cookie).set('Idempotency-Key', randomUUID()).set('If-Match', '1').send({});
        const [proposed, other] = await Promise.all([confirm(orderId, body), rival]);

        expect([proposed.status, other.status].every((status) => status < 500)).toBe(true);
        const plan = await prisma.production_plan.findUniqueOrThrow({ where: { production_plan_id: planId } });
        const workOrders = await prisma.work_order.count({ where: { production_plan_id: planId } });
        if (proposed.status === 200) {
          // 제안 확정이 이겼다 — 상대는 낡은 판(409)이거나 이미 확정됨(400)이다.
          expect([400, 409]).toContain(other.status);
          expect(plan).toMatchObject({ status_code: 'CONFIRMED' });
          expect(Number(plan.planned_qty)).toBe(50);
        } else {
          // 상대가 이겼다 — 제안 확정은 바뀐 계획을 409(PROPOSAL_CHANGED) 로 받는다.
          expect(proposed.status).toBe(409);
          expect(other.status).toBe(200);
          expect(plan.status_code).toBe(round % 2 === 0 ? 'DRAFT' : 'CONFIRMED');
        }
        // 전개는 한 번뿐이다.
        expect(workOrders).toBe(plan.status_code === 'CONFIRMED' ? 2 : 0);
      }
    }, 60_000);

    it.each([
      ['제안 순서대로', (body: ReturnType<typeof bodyOf>) => body],
      ['본문 순서를 바꿔도', (body: ReturnType<typeof bodyOf>) => ({ ...body, plans: [...body.plans].reverse() })],
    ])('작성중 계획 합이 넘을 때 하나를 줄여 확정하면 %s 200 이다 — 모든 계획을 반영한 합계로 한 번 본다', async (_, arrange) => {
      overRound += 1;
      const { orderId } = await overOrder(`OVER${overRound}`);
      const proposal = await proposalOf(orderId, 'CONTINUE');
      expect(proposal).toMatchObject({ kind: 'REVIEW_DRAFT', status: 'NEEDS_INPUT', reasons: [{ code: 'PLAN_QTY_EXCEEDS_ORDER', category: 'INPUT' }], remainingQty: -10 });
      const body = bodyOf(proposal);
      body.plans[1].plannedQty = 50;

      const response = await confirm(orderId, arrange(body)).expect(200);
      expect(response.body.plans.map((plan: { statusCode: string }) => plan.statusCode)).toEqual(['CONFIRMED', 'CONFIRMED']);
      const quantities = await prisma.production_plan.findMany({ where: { production_order_id: orderId }, orderBy: { production_plan_id: 'asc' } });
      expect(quantities.map((plan) => Number(plan.planned_qty))).toEqual([50, 50]);
    });

    it('작성중 계획 합이 그대로 넘으면 field 400 이고 저장하지 않는다', async () => {
      const { orderId } = await overOrder('OVER9');
      const response = await confirm(orderId, bodyOf(await proposalOf(orderId, 'CONTINUE'))).expect(400);
      // 수량을 바꾼 줄이 없으면 마지막 줄을 가리킨다.
      expect(response.body.errors).toEqual([expect.objectContaining({
        scope: 'field', field: 'plans[1].plannedQty', code: 'PLAN_QTY_EXCEEDS_ORDER', message: expect.stringMatching(/작성 110 · 잔량 -10/),
      })]);
      expect(await prisma.production_plan.count({ where: { production_order_id: orderId, status_code: 'CONFIRMED' } })).toBe(0);
    });

    it('줄였지만 아직 넘으면 그 줄을 가리키고 문구는 본문 반영 뒤 값이다', async () => {
      const { orderId } = await overOrder('OVER10');
      const body = bodyOf(await proposalOf(orderId, 'CONTINUE'));
      body.plans[1].plannedQty = 55;

      const response = await confirm(orderId, body).expect(400);
      expect(response.body.errors).toEqual([expect.objectContaining({
        scope: 'field', field: 'plans[1].plannedQty', code: 'PLAN_QTY_EXCEEDS_ORDER', message: expect.stringMatching(/작성 105 · 잔량 -5/),
      })]);
    });

    it('확정분이 수량을 채웠는데 작성중 계획이 남으면 보완 필요(BLOCKED DRAFT_PLAN_EXCEEDS_ORDER)다 — 목록은 조치 필요', async () => {
      expect(await proposalOf(order.U)).toMatchObject({
        kind: 'KEEP_CONFIRMED', status: 'NEEDS_INPUT', plans: [], reasons: [{ code: 'DRAFT_PLAN_EXCEEDS_ORDER', category: 'BLOCKED' }],
      });
      const detail = await request(app.getHttpServer()).get(`/api/planning/production-orders/${order.U}`).set('Cookie', cookie).expect(200);
      expect(detail.body).toMatchObject({ worklistState: 'ACTION_REQUIRED', worklistReasons: expect.arrayContaining([{ code: 'DRAFT_PLAN_PENDING', workOrderCount: 0 }]) });
    });

    it('계획일이 지난 작성중 계획은 오늘로 제안한다 — 저장값은 saved 에 남고 제안 값 그대로 확정된다', async () => {
      const proposal = await proposalOf(order.Q, 'CONTINUE');
      expect(proposal.plans[0]).toMatchObject({ planDate: localToday(), saved: expect.objectContaining({ planDate: shiftDays(localToday(), -2) }) });
      await confirm(order.Q, bodyOf(proposal)).expect(200);
    });

    it('취소된 ERP W/O 는 400 STATE_LOCKED, 범위 밖·없는 ERP W/O 는 404', async () => {
      const response = await confirm(order.G, bodyOf(await proposalOf(order.J))).expect(400);
      expect(response.body.errors[0]).toMatchObject({ scope: 'screen', code: 'STATE_LOCKED' });
      await confirm(order.OUT, bodyOf(await proposalOf(order.J))).expect(404);
      await confirm(999999999, bodyOf(await proposalOf(order.J))).expect(404);
    });
  });

  describe('보완값 재검증', () => {
    const revalidate = (orderId: bigint | number, body: unknown) =>
      request(app.getHttpServer()).post(`/api/planning/production-orders/${orderId}:revalidate-plan-proposal`).set('Cookie', cookie).send(body as object);
    const revalidated = (response: { body: unknown }) => response.body as {
      confirmable: boolean;
      alreadyProcessed: boolean;
      basis: Record<string, string>;
      proposalChanges: { basis: string }[];
      currentProposal?: Proposal;
      errors: { scope: string; field?: string; code: string; message: string }[];
      warnings: { code: string; field: string }[];
      plans: { proposalPlanKey: string; planDateSourceCode: string; workOrders: { routingOperationId: number; operationSeq: number | null; orderQty: number; predecessors: { routingOperationId: number }[]; plannedStartAt: string; plannedEndAt: string; missingFields: string[] }[] }[];
    };

    it('제안 그대로면 확정 가능이고 확정할 값을 낸다 — 저장·채번·멱등 기록이 없고 같은 본문이 그대로 확정된다', async () => {
      const orderId = await newOrder('RV-OK', planStart);
      const proposal = await proposalOf(orderId);
      const body = bodyOf(proposal);
      const before = await snapshot();

      const response = await revalidate(orderId, body).expect(200);
      expect(validator(response200('/planning/production-orders/{productionOrderId}:revalidate-plan-proposal', 'post'))(response.body)).toBe(true);
      const result = revalidated(response);
      expect(result).toMatchObject({ confirmable: true, alreadyProcessed: false, errors: [], proposalChanges: [], basis: proposal.basis });
      expect(result.currentProposal).toBeUndefined();
      const [plan] = result.plans;
      expect(plan).toMatchObject({ proposalPlanKey: 'new-1', planDateSourceCode: 'SYSTEM', splitFromPlanKey: null, bomId: proposal.plans[0].bomId, remarks: null });
      expect(plan.workOrders.map((workOrder) => [workOrder.routingOperationId, workOrder.orderQty, workOrder.plannedStartAt, workOrder.plannedEndAt]))
        .toEqual(proposal.plans[0].workOrders.map((workOrder) => [workOrder.routingOperationId, proposal.plans[0].proposedQty, workOrder.plannedStartAt, workOrder.plannedEndAt]));
      expect(plan.workOrders.map((workOrder) => workOrder.predecessors)).toEqual(proposal.plans[0].workOrders.map((workOrder) => workOrder.predecessors.map((p) => expect.objectContaining(p))));
      expect(await snapshot()).toEqual(before);

      await confirm(orderId, body).expect(200);
    });

    it('확정이 400 으로 낼 오류를 같은 code·field·문장으로 모두 낸다 — 수량 합계도 함께', async () => {
      const proposal = await proposalOf(order.J);
      const body = bodyOf(proposal);
      body.plans[0].bomId = Number(id.bomOld);
      Object.assign(body.plans[0].workOrders[0], { productionLineId: Number(id.foreignLine), defaultFgLocationId: Number(id.materialLoc), plannedEquipmentId: Number(id.eqDown) });
      const before = await snapshot();

      const confirmed = await confirm(order.J, body).expect(400);
      const result = revalidated(await revalidate(order.J, body).expect(200));
      expect(result.confirmable).toBe(false);
      expect(result.errors).toEqual(confirmed.body.errors);

      body.plans[0].plannedQty = 101;
      const over = revalidated(await revalidate(order.J, body).expect(200));
      expect(over.errors).toEqual([...confirmed.body.errors, expect.objectContaining({ field: 'plans[0].plannedQty', code: 'PLAN_QTY_EXCEEDS_ORDER' })]);
      expect(await snapshot()).toEqual(before);
    });

    it('계획 구성이 틀리면 그 오류만 내고 계획별 결과는 비운다', async () => {
      const body = bodyOf(await proposalOf(order.J));
      body.plans.push({ ...body.plans[0] });
      const result = revalidated(await revalidate(order.J, body).expect(200));
      expect(result).toMatchObject({ confirmable: false, plans: [], errors: [expect.objectContaining({ field: 'plans[1].proposalPlanKey', code: 'DUPLICATE_PLAN_KEY' })] });
    });

    it('생산 라인·기본 위치가 빈 본문(제안이 정하지 못한 칸)도 200 이고 그 칸마다 REQUIRED 다 — 확정 본문은 계약 가드가 막는다', async () => {
      const orderId = await newOrder('RV-EMPTY', planStart);
      const body = bodyOf(await proposalOf(orderId));
      Object.assign(body.plans[0].workOrders[0], { productionLineId: null, defaultFgLocationId: null, defaultScrapLocationId: null });
      const response = await revalidate(orderId, body).expect(200);
      expect(validator(response200('/planning/production-orders/{productionOrderId}:revalidate-plan-proposal', 'post'))(response.body)).toBe(true);
      const result = revalidated(response);
      const path = 'plans[0].workOrders[0]';
      expect(result.errors.map((error) => [error.field, error.code])).toEqual(expect.arrayContaining([
        [`${path}.productionLineId`, 'REQUIRED'], [`${path}.defaultFgLocationId`, 'REQUIRED'],
      ]));
      expect(result.errors.map((error) => error.code)).not.toContain('WORK_ORDER_LINE_REQUIRED');
      expect(result.plans[0].workOrders[0]).toMatchObject({ productionLineId: null, defaultFgLocationId: null });
      await confirm(orderId, body).expect(400);
    });

    it('교대를 바꾸면 계획 시각을 다시 계산하고, 다른 라인의 공정에 같은 설비를 겹치게 고르면 확정이 차단된다', async () => {
      const orderId = await newOrder('RV-WARN', planStart);
      const body = bodyOf(await proposalOf(orderId));
      Object.assign(body.plans[0].workOrders[0], { plannedShiftId: Number(id.nightShift) });
      for (const workOrder of body.plans[0].workOrders) workOrder.plannedEquipmentId = Number(id.eq1);
      // 같은 라인끼리는 이어서 만들 수 있어 막지 않는다 — 둘째 공정을 다른 라인에 둔다(사용자 2026-12-29).
      body.plans[0].workOrders[1].productionLineId = Number(id.line2);

      const result = revalidated(await revalidate(orderId, body).expect(200));
      expect(result.confirmable).toBe(false);
      expect((await confirm(orderId, body).expect(400)).body.errors).toEqual(result.errors);
      const night = result.plans[0].workOrders[0];
      expect([night.plannedStartAt, night.plannedEndAt]).toEqual([
        new Date(`${planStart}T19:00:00+07:00`).toISOString(),
        new Date(`${shiftDays(planStart, 1)}T07:00:00+07:00`).toISOString(),
      ]);
      expect(result.errors.filter((error) => error.code === 'EQUIPMENT_DOUBLE_BOOKED').map((error) => error.field)).toEqual([
        'plans[0].workOrders[0].plannedEquipmentId',
        'plans[0].workOrders[1].plannedEquipmentId',
      ]);
    });

    it('수량 초과와 설비 중복을 재검증과 확정에서 같은 필드 오류로 반환한다', async () => {
      const orderId = await newOrder('RV-QTY-OCCUPIED', planStart);
      const body = bodyOf(await proposalOf(orderId));
      body.plans[0].plannedQty = 101;
      for (const row of body.plans[0].workOrders) row.plannedEquipmentId = Number(id.eq1);
      body.plans[0].workOrders[1].productionLineId = Number(id.line2);
      const before = await snapshot();
      const result = revalidated(await revalidate(orderId, body).expect(200));
      expect(result.errors.map(({ code }) => code)).toEqual([
        'EQUIPMENT_LINE_MISMATCH', 'PLAN_QTY_EXCEEDS_ORDER', 'EQUIPMENT_DOUBLE_BOOKED', 'EQUIPMENT_DOUBLE_BOOKED',
      ]);
      expect((await confirm(orderId, body).expect(400)).body.errors).toEqual(result.errors);
      expect(await snapshot()).toEqual(before);
    });

    it('금형 중복 — 다른 라인끼리는 재검증 오류·확정 409·제안 BLOCK 이고 같은 라인은 된다(사용자 2026-12-02)', async () => {
      const free = (await prisma.equipment.create({ data: {
        plant_id: id.plant, equipment_code: `${PREFIX}-EQFREE`, equipment_name: PREFIX, equipment_type_code: 'PRESS', status_code: 'IN_SERVICE',
      } })).equipment_id;
      const orderId = await newOrder('RV-MOLD', planStart);
      let rival: bigint | null = null;
      try {
        const proposal = await proposalOf(orderId);
        const body = bodyOf(proposal);
        const [first, second] = body.plans[0].workOrders;
        expect(first).toMatchObject({ plannedMoldId: Number(id.mold), productionLineId: Number(id.line) });
        Object.assign(second, { productionLineId: Number(id.line2), plannedEquipmentId: Number(free), plannedMoldId: Number(id.mold) });

        const result = revalidated(await revalidate(orderId, body).expect(200));
        expect(result.confirmable).toBe(false);
        expect(result.errors.filter((error) => error.code === 'MOLD_DOUBLE_BOOKED').map((error) => error.field)).toEqual([
          'plans[0].workOrders[0].plannedMoldId',
          'plans[0].workOrders[1].plannedMoldId',
        ]);
        const before = await snapshot();
        const conflict = await confirm(orderId, body).expect(409);
        // 번호를 뽑기 전에 막는다 — 상대가 이 본문의 다른 공정이면 그 칸을 otherField 로 싣는다.
        expect(conflict.body).toMatchObject({ code: 'MOLD_DOUBLE_BOOKED', meta: {
          field: 'plans[0].workOrders[0].plannedMoldId', otherField: 'plans[0].workOrders[1].plannedMoldId', moldId: Number(id.mold), productionLineId: Number(id.line2),
        } });
        expect(conflict.body.meta).not.toHaveProperty('workOrderId');
        expect(conflict.body).not.toHaveProperty('conflictCause');
        expect(validator(response200('/planning/production-orders/{productionOrderId}:confirm-plan-proposal', 'post').replace('/200/', '/409/'))(conflict.body)).toBe(true);
        expect(await snapshot()).toEqual(before);

        // 같은 라인이면 막지 않는다.
        second.productionLineId = Number(id.line);
        expect(revalidated(await revalidate(orderId, body).expect(200)).errors.map((error) => error.code)).not.toContain('MOLD_DOUBLE_BOOKED');

        // 저장된 다른 라인의 W/O 가 같은 시간에 같은 금형을 쓰면 제안이 BLOCK 으로 보인다.
        const window = proposal.plans[0].workOrders[0];
        rival = (await prisma.work_order.create({ data: {
          work_order_no: `${PREFIX}-WO-MOLD`, routing_operation_id: id.op10, item_id: id.itemOk, order_qty: 1, uom_id: id.uom, status_code: 'PLANNED',
          production_line_id: id.line2, planned_mold_id: id.mold, planned_start_at: new Date(window.plannedStartAt), planned_end_at: new Date(window.plannedEndAt),
        } })).work_order_id;
        const blocked = await proposalOf(orderId);
        expect(blocked.plans[0].workOrders[0].issues).toContainEqual(expect.objectContaining({ severity: 'BLOCK', code: 'MOLD_DOUBLE_BOOKED', field: 'plannedMoldId' }));
        expect(blocked.reasons).toContainEqual({ code: 'MOLD_DOUBLE_BOOKED', category: 'INPUT' });
      } finally {
        if (rival !== null) await prisma.work_order.delete({ where: { work_order_id: rival } });
        await prisma.equipment.delete({ where: { equipment_id: free } });
      }
    });

    it('기준이 바뀌었으면 proposalChanges·currentProposal 이고 확정 가능이 아니다 — 응답 basis 로 확정하면 저장된다', async () => {
      const orderId = await newOrder('RV-BASIS', planStart);
      const body = bodyOf(await proposalOf(orderId));
      await prisma.production_order.update({ where: { production_order_id: orderId }, data: { order_qty: 90, version_no: { increment: 1 } } });
      body.plans[0].plannedQty = 90;

      const result = revalidated(await revalidate(orderId, body).expect(200));
      expect(result).toMatchObject({ confirmable: false, errors: [], proposalChanges: [{ basis: 'productionOrder' }] });
      expect(result.currentProposal).toMatchObject({ productionOrderId: Number(orderId), remainingQty: 90 });
      await confirm(orderId, body).expect(409);
      await confirm(orderId, { ...body, basis: result.basis }).expect(200);
    });

    it('이미 처리된 ERP W/O 는 alreadyProcessed, 취소는 STATE_LOCKED, 범위 밖·없는 ERP W/O 는 404', async () => {
      const body = bodyOf(await proposalOf(order.J));
      await confirm(order.A, bodyOf(await proposalOf(order.A))).expect(200);
      expect(revalidated(await revalidate(order.A, body).expect(200))).toMatchObject({ confirmable: false, alreadyProcessed: true, errors: [], plans: [] });
      expect(revalidated(await revalidate(order.G, body).expect(200)).errors).toEqual([expect.objectContaining({ scope: 'screen', code: 'STATE_LOCKED' })]);
      await revalidate(order.OUT, body).expect(404);
      await revalidate(999999999, body).expect(404);
    });

    it('권한이 없으면 403', async () => {
      await request(app.getHttpServer()).post(`/api/planning/production-orders/${order.J}:revalidate-plan-proposal`).set('Cookie', strangerCookie)
        .send(bodyOf(await proposalOf(order.J))).expect(403);
    });
  });

  /**
   * 계획일 휴일 보정 — 이 묶음만 공장에 작업 캘린더를 붙인다(앞 묶음은 캘린더·정책이 없어 판정 불가다).
   * 공장 근무일 정책은 두지 않는다 — 캘린더에 없는 날은 판정 불가라 요일에 기대지 않는다.
   */
  describe('계획일 휴일 보정', () => {
    const H = shiftDays(localToday(), 20);
    const S = shiftDays(localToday(), 40);
    let calendarId: bigint;
    const setDay = (date: string, type: string, reason: string | null = null) => prisma.work_calendar_day.upsert({
      where: { work_calendar_id_calendar_date: { work_calendar_id: calendarId, calendar_date: new Date(`${date}T00:00:00.000Z`) } },
      create: { work_calendar_id: calendarId, calendar_date: new Date(`${date}T00:00:00.000Z`), day_type_code: type, reason_code: reason },
      update: { day_type_code: type, reason_code: reason },
    });
    const draftAt = async (key: string, date: string, source: string) => {
      const orderId = await newOrder(key, date);
      await prisma.production_plan.create({ data: {
        production_order_id: orderId, plan_no: `${PREFIX}-PP-${key}`, plan_date: new Date(`${date}T00:00:00.000Z`), planned_qty: 100,
        uom_id: id.uom, bom_id: id.bomOk, routing_id: id.routingOk, status_code: 'DRAFT', plan_date_source_code: source,
      } });
      return orderId;
    };
    const savedSource = async (orderId: bigint) =>
      (await prisma.production_plan.findMany({ where: { production_order_id: orderId }, select: { plan_date: true, plan_date_source_code: true } }))
        .map((row) => [row.plan_date.toISOString().slice(0, 10), row.plan_date_source_code]);

    beforeEach(async () => {
      calendarId = (await prisma.work_calendar.create({ data: { calendar_code: `${PREFIX}-CAL`, calendar_name: PREFIX } })).work_calendar_id;
      await prisma.work_calendar_application.create({ data: {
        work_calendar_id: calendarId, target_type_code: 'PLANT', target_id: id.plant, effective_from: new Date('2026-01-01T00:00:00.000Z'),
      } });
      await setDay(H, 'HOLIDAY', 'PUBLIC_HOLIDAY');
      await setDay(shiftDays(H, 1), 'HOLIDAY', 'PUBLIC_HOLIDAY');
      await setDay(shiftDays(H, 2), 'WORKING');
      await setDay(S, 'HOLIDAY');
      await setDay(shiftDays(S, 1), 'HOLIDAY');
      await setDay(shiftDays(S, 2), 'WORKING');
    });

    it('새 계획의 계획일이 휴일이면 휴일 아닌 첫날로 옮기고 원래 날짜·건너뛴 휴일을 낸다 — W/O 창도 옮긴 날이다', async () => {
      const proposal = await proposalOf(await newOrder('HOL-NEW', H));
      expect(proposal.plans[0]).toMatchObject({
        planDate: shiftDays(H, 2),
        planDateSourceCode: 'SYSTEM',
        planDateAdjustment: { originalDate: H, adjustedDate: shiftDays(H, 2), outcomeCode: 'ADJUSTED', searchLimitDays: 31 },
        planDateCalendar: { date: shiftDays(H, 2), statusCode: 'WORKING', sourceCode: 'PLANT_CALENDAR' },
      });
      expect(proposal.plans[0].planDateAdjustment.skippedDays.map((day) => [day.date, day.reasonCode])).toEqual([[H, 'PUBLIC_HOLIDAY'], [shiftDays(H, 1), 'PUBLIC_HOLIDAY']]);
      expect(proposal.plans[0].issues.filter((issue) => issue.field === 'planDate')).toEqual([]);
      expect(proposal.plans[0].workOrders[0].plannedStartAt.slice(0, 10)).toBe(shiftDays(H, 2));
      expect(validator(response200('/planning/production-orders:plan-proposals', 'get'))((await propose(order['HOL-NEW']).expect(200)).body)).toBe(true);
    });

    it('날짜 출처는 본문 값을 저장한다 — 제안 날짜 그대로면 SYSTEM, 고친 날짜를 SYSTEM 으로 보내면 400, USER 면 휴일이어도 저장하고 기록을 남긴다', async () => {
      const keptOrder = await newOrder('HOL-KEEP', H);
      const kept = await proposalOf(keptOrder);
      const response = await confirm(keptOrder, bodyOf(kept)).expect(200);
      expect(response.body.plans[0].planDateCalendar).toMatchObject({ date: shiftDays(H, 2), statusCode: 'WORKING' });
      expect(validator(response200('/planning/production-orders/{productionOrderId}:confirm-plan-proposal', 'post'))(response.body)).toBe(true);
      expect(await savedSource(keptOrder)).toEqual([[shiftDays(H, 2), 'SYSTEM']]);

      const changedOrder = await newOrder('HOL-EDIT', H);
      const body = bodyOf(await proposalOf(changedOrder));
      body.plans[0].planDate = H;
      const mismatch = await confirm(changedOrder, body).expect(400);
      expect(mismatch.body.errors).toEqual([expect.objectContaining({ field: 'plans[0].planDateSourceCode', code: 'PLAN_DATE_SOURCE_MISMATCH', message: expect.stringContaining(shiftDays(H, 2)) })]);
      body.plans[0].planDateSourceCode = 'USER';
      const key = randomUUID();
      const changed = await confirm(changedOrder, body, key).expect(200);
      expect(changed.body.plans[0].planDateCalendar).toMatchObject({ date: H, statusCode: 'HOLIDAY' });
      expect(await savedSource(changedOrder)).toEqual([[H, 'USER']]);
      expect(await prisma.audit_event.findMany({ where: { target_type_code: 'PRODUCTION_ORDER', target_id: changedOrder } })).toEqual([expect.objectContaining({
        event_type_code: 'UPDATE', correlation_id: key,
        before_value: { systemDate: shiftDays(H, 2) },
        after_value: { eventCode: 'PLAN_DATE_USER_ON_HOLIDAY', detail: expect.objectContaining({ productionPlanId: changed.body.plans[0].productionPlanId, planDate: H, calendarStatusCode: 'HOLIDAY' }) },
      })]);
      // 휴일이 아닌 USER 날짜·SYSTEM 날짜는 남기지 않는다.
      expect(await prisma.audit_event.count({ where: { target_type_code: 'PRODUCTION_ORDER', target_id: order['HOL-NEW'] } })).toBe(0);
    });

    it('사용자가 고른 작성중 계획일은 휴일이어도 옮기지 않고 WARN 만 낸다 — 확정을 막지 않는다', async () => {
      const orderId = await draftAt('HOL-USER', H, 'USER');
      const proposal = await proposalOf(orderId, 'CONTINUE');
      expect(proposal.status).toBe('CONFIRMABLE');
      expect(proposal.plans[0]).toMatchObject({
        planDate: H, planDateSourceCode: 'USER', planDateAdjustment: { outcomeCode: 'USER_SPECIFIED', adjustedDate: null, skippedDays: [] },
        planDateCalendar: { statusCode: 'HOLIDAY' },
      });
      expect(proposal.plans[0].issues).toContainEqual(expect.objectContaining({ severity: 'WARN', code: 'PLAN_DATE_HOLIDAY', field: 'planDate' }));
      await confirm(orderId, bodyOf(proposal)).expect(200);
      expect(await savedSource(orderId)).toEqual([[H, 'USER']]);
    });

    it('시스템이 고른 작성중 계획일은 휴일이면 옮긴다', async () => {
      const proposal = await proposalOf(await draftAt('HOL-SYS', H, 'SYSTEM'), 'CONTINUE');
      expect(proposal.plans[0]).toMatchObject({ planDate: shiftDays(H, 2), planDateSourceCode: 'SYSTEM', planDateAdjustment: { outcomeCode: 'ADJUSTED' } });
    });

    it('판정할 수 없는 날은 옮기지 않고 WARN PLAN_DATE_UNDETERMINED 다', async () => {
      const date = shiftDays(H, 5);
      const proposal = await proposalOf(await newOrder('HOL-UND', date));
      expect(proposal.plans[0]).toMatchObject({
        planDate: date, planDateAdjustment: { outcomeCode: 'NOT_ADJUSTED_UNDETERMINED', adjustedDate: null }, planDateCalendar: { statusCode: 'UNDETERMINED', sourceCode: 'NOT_CONFIGURED' },
      });
      expect(proposal.plans[0].issues).toContainEqual(expect.objectContaining({ severity: 'WARN', code: 'PLAN_DATE_UNDETERMINED', field: 'planDate' }));
    });

    it('검토 뒤 보정에 쓴 날의 판정이 바뀌면 409 calendar 이고, 다시 조회하면 새 판정으로 옮긴다', async () => {
      const orderId = await newOrder('HOL-409', S);
      const reviewed = await proposalOf(orderId);
      expect(reviewed.plans[0].planDate).toBe(shiftDays(S, 2));
      await setDay(shiftDays(S, 1), 'WORKING');
      const response = await confirm(orderId, bodyOf(reviewed)).expect(409);
      expect(response.body).toMatchObject({ code: 'PROPOSAL_CHANGED', proposalChanges: [expect.objectContaining({ basis: 'calendar' })] });
      expect((await proposalOf(orderId)).plans[0].planDate).toBe(shiftDays(S, 1));
    });

    it('사용자가 고른 날의 판정만 바뀌면 409 가 아니다 — 경고만 바뀐다', async () => {
      const orderId = await draftAt('HOL-USER-409', S, 'USER');
      const reviewed = await proposalOf(orderId, 'CONTINUE');
      expect(reviewed.plans[0].planDateCalendar.statusCode).toBe('HOLIDAY');
      await setDay(S, 'WORKING');
      try {
        await confirm(orderId, bodyOf(reviewed)).expect(200);
      } finally {
        await setDay(S, 'HOLIDAY');
      }
    });
  });

  describe('OA 자동 W/O 공장', () => {
    /** 그날 자동 라우팅 공정 정책이 걸린 공장 — 실행기는 이 시험에서 꺼져 있다(AUTO_WORK_ORDER_ENABLED 없음). */
    async function withAutoPolicy(run: () => Promise<void>): Promise<void> {
      await prisma.operation_policy.create({ data: {
        policy_code: 'AUTO_ROUTING_PROCESS', plant_id: id.plant, value_text: `${PREFIX}-ASSY`, effective_from: new Date('2026-01-01T00:00:00.000Z'),
      } });
      try {
        await run();
      } finally {
        await prisma.operation_policy.deleteMany({ where: { plant_id: id.plant, policy_code: 'AUTO_ROUTING_PROCESS' } });
      }
    }

    it('제안 조회는 표시만 한다 — AUTO_WORK_ORDER · 변경 없음 · 계획 없음 · 실행기의 마지막 시도와 실패 까닭', async () => {
      const orderId = await newOrder('OA-SHOW', planStart);
      const attemptedAt = new Date('2026-11-16T02:15:00.000Z');
      await prisma.production_order.update({ where: { production_order_id: orderId }, data: { auto_work_order_attempted_at: attemptedAt, auto_work_order_error_text: '품목의 ERP 기본 BOM 이 없습니다.' } });
      const before = await proposalOf(orderId);
      expect(before.kind).toBe('NEW_PLAN');
      expect((before as unknown as { autoWorkOrder: unknown }).autoWorkOrder).toBeNull();
      await withAutoPolicy(async () => {
        const response = await propose(orderId).expect(200);
        expect(validator(response200('/planning/production-orders:plan-proposals', 'get'))(response.body)).toBe(true);
        const proposal = (response.body as { items: (Proposal & { autoWorkOrder: unknown })[] }).items[0];
        expect(proposal).toMatchObject({ kind: 'AUTO_WORK_ORDER', status: 'NO_CHANGE', reasons: [], plans: [], issues: [] });
        expect(proposal.autoWorkOrder).toEqual({ lastAttemptedAt: attemptedAt.toISOString(), errorText: '품목의 ERP 기본 BOM 이 없습니다.' });
      });
    });

    it('확정은 400 AUTO_WORK_ORDER_PLANT 이고 저장하지 않는다 — 정책을 거두면 같은 제안이 다시 확정된다', async () => {
      const orderId = await newOrder('OA-CONFIRM', planStart);
      const reviewed = await proposalOf(orderId);
      const body = bodyOf(reviewed);
      await withAutoPolicy(async () => {
        const rejected = await confirm(orderId, body).expect(400);
        expect(rejected.body).toEqual({ errors: [expect.objectContaining({ scope: 'screen', code: 'AUTO_WORK_ORDER_PLANT' })] });
        expect(await prisma.production_plan.count({ where: { production_order_id: orderId } })).toBe(0);
      });
      await confirm(orderId, body).expect(200);
    });

    it('재검증도 확정과 같은 오류 하나(AUTO_WORK_ORDER_PLANT)를 200 으로 내고 아무것도 바꾸지 않는다', async () => {
      const orderId = await newOrder('OA-REVAL', planStart);
      const body = bodyOf(await proposalOf(orderId));
      await withAutoPolicy(async () => {
        const before = await snapshot();
        const confirmed = await confirm(orderId, body).expect(400);
        const response = await request(app.getHttpServer())
          .post(`/api/planning/production-orders/${orderId}:revalidate-plan-proposal`).set('Cookie', cookie).send(body).expect(200);
        expect(validator(response200('/planning/production-orders/{productionOrderId}:revalidate-plan-proposal', 'post'))(response.body)).toBe(true);
        expect(response.body).toMatchObject({ confirmable: false, alreadyProcessed: false, plans: [], warnings: [], errors: confirmed.body.errors });
        expect(await snapshot()).toEqual(before);
      });
    });
  });

  describe('기존 작성중 계획 — 이어서 · 새로', () => {
    const revalidateBody = (orderId: bigint, body: unknown) =>
      request(app.getHttpServer()).post(`/api/planning/production-orders/${orderId}:revalidate-plan-proposal`).set('Cookie', cookie).send(body as object);

    it('기본 조회는 대체할 새 계획과 작성중 계획 요약이다 — 이어서로 조회하면 작성중 계획을 검토한다', async () => {
      const { orderId, planId } = await draftOrder('KEY-SHOW');
      const response = await propose(orderId).expect(200);
      expect(validator(response200('/planning/production-orders:plan-proposals', 'get'))(response.body)).toBe(true);
      const replace = (response.body as { items: Proposal[] }).items[0];
      expect(replace).toMatchObject({ kind: 'NEW_PLAN', status: 'CONFIRMABLE', draftPlanQty: 50 });
      expect(replace.plans.map((plan) => [plan.proposalPlanKey, plan.proposedQty])).toEqual([['new-1', 100]]);
      expect(replace.existingDrafts).toEqual([expect.objectContaining({
        productionPlanId: Number(planId), versionNo: 1, plannedQty: 50, statusCode: 'DRAFT', createdAutomatically: false, plannedLineId: null, plannedLineCode: null,
      })]);
      const continued = await proposalOf(orderId, 'CONTINUE');
      expect(continued).toMatchObject({ kind: 'REVIEW_DRAFT', existingDrafts: replace.existingDrafts });
      expect(continued.plans.map((plan) => plan.proposalPlanKey)).toEqual([`plan-${planId}`]);
    });

    it('고르지 않으면 400 EXISTING_DRAFT_ACTION_REQUIRED 이고 작성중 계획을 건드리지 않는다 — 재검증도 같은 오류', async () => {
      const { orderId } = await draftOrder('KEY-NONE');
      const { existingDraftAction: _, replacedDrafts: __, ...body } = bodyOf(await proposalOf(orderId)) as Record<string, unknown>;
      const before = await snapshot();
      const response = await confirm(orderId, body).expect(400);
      expect(response.body.errors).toEqual([expect.objectContaining({ field: 'existingDraftAction', code: 'EXISTING_DRAFT_ACTION_REQUIRED', message: expect.stringContaining(`${PREFIX}-PP-`) })]);
      expect((await revalidateBody(orderId, body).expect(200)).body.errors).toEqual(response.body.errors);
      expect(await snapshot()).toEqual(before);
    });

    it('새로 — 한 트랜잭션에서 작성중 계획을 지우고 새 계획을 확정한다 · 수량 한도는 대체 후 기준 · 기록은 그 요청의 키로 남는다', async () => {
      const { orderId, planId } = await draftOrder('KEY-REPLACE');
      const body = bodyOf(await proposalOf(orderId));
      expect(body).toMatchObject({ existingDraftAction: 'REPLACE', replacedDrafts: [{ productionPlanId: Number(planId), versionNo: 1 }] });
      const key = randomUUID();
      const response = await confirm(orderId, body, key).expect(200);
      expect(validator(response200('/planning/production-orders/{productionOrderId}:confirm-plan-proposal', 'post'))(response.body)).toBe(true);
      expect(response.body.replacedDrafts).toEqual([{ productionPlanId: Number(planId), planNo: `${PREFIX}-PP-KEY-REPLACE` }]);
      expect(await prisma.production_plan.findUnique({ where: { production_plan_id: planId } })).toBeNull();
      const plans = await prisma.production_plan.findMany({ where: { production_order_id: orderId } });
      expect(plans.map((plan) => [plan.status_code, Number(plan.planned_qty)])).toEqual([['CONFIRMED', 100]]);
      const audits = await prisma.audit_event.findMany({ where: { target_type_code: 'PRODUCTION_ORDER', target_id: orderId } });
      expect(audits).toEqual([expect.objectContaining({
        event_type_code: 'DELETE', correlation_id: key, performed_by: expect.any(BigInt),
        after_value: { eventCode: 'PLAN_DRAFT_REPLACED', detail: { newPlanIds: [Number(plans[0].production_plan_id)] } },
        before_value: { drafts: [expect.objectContaining({ productionPlanId: Number(planId), versionNo: 1, plannedQty: 50 })] },
      })]);
      await confirm(orderId, body, key).expect(200);
      expect(await prisma.audit_event.count({ where: { target_type_code: 'PRODUCTION_ORDER', target_id: orderId } })).toBe(1);
    });

    it('새로 — 확정을 취소한 작성중 계획도 갈아 끼운다 · 취소 W/O 는 남고 계획 연결이 빈다(사용자 2026-12-02)', async () => {
      const { orderId, planId } = await draftOrder('KEY-UNCONFIRMED');
      // 확정 취소가 남기는 모양 — 작성중 계획을 CANCELLED W/O 가 가리킨다.
      const cancelled = await prisma.work_order.create({ data: {
        work_order_no: `${PREFIX}-WO-UNCONFIRMED`, production_plan_id: planId, routing_operation_id: id.op10, item_id: id.itemOk,
        order_qty: 50, uom_id: id.uom, status_code: 'CANCELLED',
      } });
      try {
        await confirm(orderId, bodyOf(await proposalOf(orderId))).expect(200);
        expect(await prisma.production_plan.findUnique({ where: { production_plan_id: planId } })).toBeNull();
        expect(await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: cancelled.work_order_id } })).toMatchObject({ status_code: 'CANCELLED', production_plan_id: null });
      } finally {
        await prisma.work_order.delete({ where: { work_order_id: cancelled.work_order_id } });
      }
    });

    it('새로 — 사람이 본 작성중 계획의 판이 지금과 다르면 409 plans 이고 아무것도 지우지 않는다', async () => {
      const { orderId, planId } = await draftOrder('KEY-STALE');
      const body = bodyOf(await proposalOf(orderId));
      const stale = { ...body, replacedDrafts: [{ productionPlanId: Number(planId), versionNo: 9 }] };
      const response = await confirm(orderId, stale).expect(409);
      expect(response.body).toMatchObject({ code: 'PROPOSAL_CHANGED', proposalChanges: [expect.objectContaining({ basis: 'plans' })] });
      expect(await prisma.production_plan.count({ where: { production_plan_id: planId } })).toBe(1);
      expect((await revalidateBody(orderId, stale).expect(200)).body).toMatchObject({ confirmable: false, proposalChanges: [expect.objectContaining({ basis: 'plans' })] });
    });

    it('새로 — 지울 작성중 계획을 다른 계획이 분할 원본으로 가리키면 재검증은 그 오류로 확정 불가, 확정은 번호를 뽑기 전에 409 INVALID_STATE', async () => {
      const { orderId, planId } = await draftOrder('KEY-PINNED');
      const child = await prisma.production_plan.create({ data: {
        production_order_id: orderId, plan_no: `${PREFIX}-PP-KEY-PINNED-C`, plan_date: new Date(`${planStart}T00:00:00.000Z`), planned_qty: 30,
        uom_id: id.uom, bom_id: id.bomOk, routing_id: id.routingOk, status_code: 'CONFIRMED', confirmed_at: new Date(), split_of_plan_id: planId,
      } });
      try {
        const body = bodyOf(await proposalOf(orderId));
        const checked = await revalidateBody(orderId, body).expect(200);
        expect(checked.body.confirmable).toBe(false);
        expect(checked.body.errors[0]).toMatchObject({ scope: 'screen', code: 'INVALID_STATE', message: expect.stringContaining(`${PREFIX}-PP-KEY-PINNED`) });
        const before = await snapshot();
        const response = await confirm(orderId, body).expect(409);
        expect(response.body).toMatchObject({ code: 'INVALID_STATE', message: checked.body.errors[0].message });
        expect(await snapshot()).toEqual(before);
      } finally {
        await prisma.production_plan.delete({ where: { production_plan_id: child.production_plan_id } });
      }
    });

    it('새로 — 작성중 계획을 싣거나 지울 계획을 비우면 400', async () => {
      const { orderId, planId } = await draftOrder('KEY-REPLACE-BAD');
      const body = bodyOf(await proposalOf(orderId));
      await confirm(orderId, { ...body, replacedDrafts: [] }).expect(400).expect(({ body: error }) => {
        expect(error.errors).toEqual([expect.objectContaining({ field: 'replacedDrafts', code: 'REQUIRED' })]);
      });
      const withDraft = { ...body, plans: [{ ...body.plans[0], proposalPlanKey: `plan-${planId}`, savedVersionNo: 1 }] };
      await confirm(orderId, withDraft).expect(400).expect(({ body: error }) => {
        expect(error.errors).toEqual([expect.objectContaining({ field: 'plans[0].proposalPlanKey', code: 'INVALID' })]);
      });
    });

    it('이어서 — 작성중 계획을 나눠 새 계획을 더하면 둘 다 확정되고 나누기 전 키를 돌려준다', async () => {
      const { orderId, planId } = await draftOrder('KEY-SPLIT');
      const body = bodyOf(await proposalOf(orderId, 'CONTINUE'));
      body.plans[0].plannedQty = 30;
      body.plans.push({ ...body.plans[0], proposalPlanKey: 'new-1', planDate: shiftDays(planStart, 1), planDateSourceCode: 'USER', plannedQty: 20, savedVersionNo: undefined, splitFromPlanKey: `plan-${planId}` } as (typeof body.plans)[number]);

      const checked = await revalidateBody(orderId, body).expect(200);
      expect(checked.body).toMatchObject({ confirmable: true, errors: [] });
      expect(checked.body.plans.map((plan: { proposalPlanKey: string; planSource: string; splitFromPlanKey: string | null }) => [plan.proposalPlanKey, plan.planSource, plan.splitFromPlanKey]))
        .toEqual([[`plan-${planId}`, 'EXISTING_DRAFT', null], ['new-1', 'NEW', `plan-${planId}`]]);

      const response = await confirm(orderId, body).expect(200);
      expect(response.body.replacedDrafts).toEqual([]);
      expect(response.body.plans.map((plan: { proposalPlanKey: string; splitFromPlanKey: string | null; statusCode: string }) => [plan.proposalPlanKey, plan.splitFromPlanKey, plan.statusCode]))
        .toEqual([[`plan-${planId}`, null, 'CONFIRMED'], ['new-1', `plan-${planId}`, 'CONFIRMED']]);
      const plans = await prisma.production_plan.findMany({ where: { production_order_id: orderId }, orderBy: { production_plan_id: 'asc' } });
      expect(plans.map((plan) => [plan.production_plan_id, Number(plan.planned_qty), plan.split_of_plan_id])).toEqual([[planId, 30, null], [expect.any(BigInt), 20, null]]);
    });

    it('이어서 — 작성중 계획을 빼거나 판을 빼면 400, 판이 다르면 409, 더한 계획이 수량을 넘으면 400', async () => {
      const { orderId, planId } = await draftOrder('KEY-CONT-BAD');
      const body = bodyOf(await proposalOf(orderId, 'CONTINUE'));
      const extra = { ...body.plans[0], proposalPlanKey: 'new-1', planDate: shiftDays(planStart, 1), planDateSourceCode: 'USER', plannedQty: 60, savedVersionNo: undefined } as (typeof body.plans)[number];
      await confirm(orderId, { ...body, plans: [extra] }).expect(400).expect(({ body: error }) => {
        expect(error.errors).toEqual([expect.objectContaining({ field: 'plans', code: 'INVALID' })]);
      });
      await confirm(orderId, { ...body, plans: [{ ...body.plans[0], savedVersionNo: undefined }] }).expect(400).expect(({ body: error }) => {
        expect(error.errors).toEqual([expect.objectContaining({ field: 'plans[0].savedVersionNo', code: 'REQUIRED' })]);
      });
      await confirm(orderId, { ...body, plans: [{ ...body.plans[0], savedVersionNo: 5 }] }).expect(409);
      await confirm(orderId, { ...body, plans: [...body.plans, extra] }).expect(400).expect(({ body: error }) => {
        expect(error.errors).toEqual([expect.objectContaining({ field: 'plans[1].plannedQty', code: 'PLAN_QTY_EXCEEDS_ORDER' })]);
      });
      expect(await prisma.production_plan.findMany({ where: { production_order_id: orderId }, select: { production_plan_id: true, status_code: true } }))
        .toEqual([{ production_plan_id: planId, status_code: 'DRAFT' }]);
    });
  });

  describe('계획 시각 — 시스템 · 직접', () => {
    const revalidate = (orderId: bigint, body: unknown) =>
      request(app.getHttpServer()).post(`/api/planning/production-orders/${orderId}:revalidate-plan-proposal`).set('Cookie', cookie).send(body as object);
    const local = (date: string, time: string): string => new Date(`${date}T${time}+07:00`).toISOString();

    it('직접 정한 시각은 그대로 저장한다 — 교대를 골라도 다시 계산하지 않고 교대 밖이면 경고만, 재검증은 최종 시각·출처를 낸다', async () => {
      const orderId = await newOrder('TIME-USER', planStart);
      const body = bodyOf(await proposalOf(orderId));
      const [first, second] = body.plans[0].workOrders;
      Object.assign(first, { plannedTimeSourceCode: 'USER', plannedShiftId: Number(id.nightShift), plannedStartAt: local(planStart, '13:00:00'), plannedEndAt: local(planStart, '21:00:00') });
      Object.assign(second, { plannedTimeSourceCode: 'USER', plannedStartAt: local(planStart, '20:00:00'), plannedEndAt: local(shiftDays(planStart, 1), '02:00:00') });

      const checked = await revalidate(orderId, body).expect(200);
      expect(validator(response200('/planning/production-orders/{productionOrderId}:revalidate-plan-proposal', 'post'))(checked.body)).toBe(true);
      expect(checked.body).toMatchObject({ confirmable: true, errors: [], corrections: [] });
      expect(checked.body.plans[0].workOrders.map((workOrder: Record<string, unknown>) => [workOrder.plannedTimeSourceCode, workOrder.plannedStartAt, workOrder.plannedEndAt])).toEqual([
        ['USER', local(planStart, '13:00:00'), local(planStart, '21:00:00')],
        ['USER', local(planStart, '20:00:00'), local(shiftDays(planStart, 1), '02:00:00')],
      ]);
      expect(checked.body.warnings.filter((warning: { code: string }) => warning.code.startsWith('PLAN_TIME')).map((warning: { code: string; field: string }) => [warning.code, warning.field])).toEqual([
        ['PLAN_TIME_OUTSIDE_SHIFT', 'plans[0].workOrders[0].plannedStartAt'],
        ['PLAN_TIME_PRECEDENCE', 'plans[0].workOrders[1].plannedStartAt'],
      ]);

      const key = randomUUID();
      const response = await confirm(orderId, body, key).expect(200);
      const workOrders = await prisma.work_order.findMany({ where: { production_plan_id: BigInt(response.body.plans[0].productionPlanId) }, orderBy: { routing_operation: { operation_seq: 'asc' } } });
      expect(workOrders.map((row) => [row.planned_start_at?.toISOString(), row.planned_end_at?.toISOString(), row.planned_shift_id])).toEqual([
        [local(planStart, '13:00:00'), local(planStart, '21:00:00'), id.nightShift],
        [local(planStart, '20:00:00'), local(shiftDays(planStart, 1), '02:00:00'), null],
      ]);
      // 시각을 직접 고친 것은 기록하지 않는다.
      expect(await prisma.audit_event.count({ where: { target_type_code: 'PRODUCTION_ORDER', target_id: orderId } })).toBe(0);
    });

    it('시스템 시각은 교대로 다시 계산하고 화면이 보던 값과 다르면 corrections 로 알린다 — 확정은 다시 계산한 값을 저장한다', async () => {
      const orderId = await newOrder('TIME-SYS', planStart);
      const body = bodyOf(await proposalOf(orderId));
      const shown = local(planStart, '07:00:00');
      Object.assign(body.plans[0].workOrders[0], { plannedShiftId: Number(id.nightShift), plannedStartAt: shown });

      const checked = await revalidate(orderId, body).expect(200);
      expect(checked.body.corrections).toEqual([expect.objectContaining({
        field: 'plans[0].workOrders[0].plannedStartAt', reasonCode: 'SYSTEM_TIME_RECALCULATED', from: shown, to: local(planStart, '19:00:00'),
      })]);
      expect(checked.body.plans[0].workOrders[0]).toMatchObject({ plannedTimeSourceCode: 'SYSTEM', plannedStartAt: local(planStart, '19:00:00'), plannedEndAt: local(shiftDays(planStart, 1), '07:00:00') });

      const response = await confirm(orderId, body).expect(200);
      const first = await prisma.work_order.findFirstOrThrow({ where: { production_plan_id: BigInt(response.body.plans[0].productionPlanId) }, orderBy: { routing_operation: { operation_seq: 'asc' } } });
      expect(first.planned_start_at?.toISOString()).toBe(local(planStart, '19:00:00'));
    });

    it('표준 C/T를 제안, 재검증과 확정에 같은 방식으로 적용한다 — 금형 공정은 C/T ÷ 금형 사용 캐비티 (사용자 2026-12-02)', async () => {
      const orderId = await newOrder('TIME-CYCLE', shiftDays(planStart, 25));
      await prisma.routing_operation.update({
        where: { routing_operation_id: id.op10 },
        data: { standard_cycle_time_sec: 12 },
      });
      // 조립(금형 없음) 5초/개 — 사출은 12초 ÷ 3 = 4초/개라 계획 행의 병목은 조립이다.
      await prisma.routing_operation.update({ where: { routing_operation_id: id.op20 }, data: { standard_cycle_time_sec: 5 } });
      // 캐비티 4개 중 하나가 막혀 3개만 쓴다 — 기준 수량은 명목 캐비티가 아니라 3.
      await prisma.mold.update({ where: { mold_id: id.mold }, data: { cavity_count: 4, active_cavity_count: 3 } });
      try {
        const proposal = await proposalOf(orderId);
        const shown = proposal.plans[0].workOrders[0];
        const body = bodyOf(proposal);
        const expectedSeconds = (proposal.plans[0].proposedQty * 12) / 3;
        expect(shown).toMatchObject({ expectedDurationSec: expectedSeconds, standardCycleQty: 3, cycleTimeSource: 'ROUTING_OPERATION' });
        expect(proposal.plans[0].workOrders[1]).toMatchObject({ expectedDurationSec: proposal.plans[0].proposedQty * 5, standardCycleQty: 1 });
        const checked = await revalidate(orderId, body).expect(200);
        const times = checked.body.plans[0].workOrders[0];
        expect(times).toMatchObject({
          expectedDurationSec: expectedSeconds,
          standardCycleQty: 3,
          plannedStartAt: shown.plannedStartAt,
          plannedEndAt: shown.plannedEndAt,
        });
        // 시각은 C/T 로 늘이지 않는다 — 교대 없는 새 계획은 근무일 하루다(사용자 2026-12-02).
        expect(Date.parse(times.plannedEndAt) - Date.parse(times.plannedStartAt)).toBe(24 * 3600 * 1000);
        const confirmed = await confirm(orderId, body).expect(200);
        const stored = await prisma.work_order.findFirstOrThrow({
          where: {
            production_plan_id: BigInt(confirmed.body.plans[0].productionPlanId),
            routing_operation_id: id.op10,
          },
        });
        expect(stored.planned_end_at?.toISOString()).toBe(times.plannedEndAt);
        const plan = await request(app.getHttpServer()).get(`/api/planning/production-plans/${confirmed.body.plans[0].productionPlanId}`).set('Cookie', cookie).expect(200);
        expect(plan.body).toMatchObject({ standardCycleTimeSec: 5, standardCycleQty: 1, expectedDurationSec: proposal.plans[0].proposedQty * 5 });
      } finally {
        await prisma.routing_operation.updateMany({
          where: { routing_operation_id: { in: [id.op10, id.op20] } },
          data: { standard_cycle_time_sec: null },
        });
        await prisma.mold.update({ where: { mold_id: id.mold }, data: { cavity_count: 1, active_cavity_count: null } });
      }
    });

    it('MES 관리를 끈 공정은 제안·확정에 W/O 가 없고 계획 C/T 에도 끼지 않는다(사용자 2026-12-16)', async () => {
      const orderId = await newOrder('MES-MANAGED', shiftDays(planStart, 27));
      await prisma.routing_operation.update({ where: { routing_operation_id: id.op10 }, data: { standard_cycle_time_sec: 4 } });
      // 꺼진 20 의 C/T 가 더 길다 — 끼면 계획 병목이 20 이 된다.
      await prisma.routing_operation.update({ where: { routing_operation_id: id.op20 }, data: { standard_cycle_time_sec: 9, mes_managed: false } });
      try {
        const proposal = await proposalOf(orderId);
        expect(proposal.plans[0].workOrders.map((row) => row.routingOperationId)).toEqual([Number(id.op10)]);
        const confirmed = await confirm(orderId, bodyOf(proposal)).expect(200);
        const planId = BigInt(confirmed.body.plans[0].productionPlanId);
        const workOrders = await prisma.work_order.findMany({ where: { production_plan_id: planId }, select: { routing_operation_id: true } });
        expect(workOrders).toEqual([{ routing_operation_id: id.op10 }]);
        const plan = await request(app.getHttpServer()).get(`/api/planning/production-plans/${planId}`).set('Cookie', cookie).expect(200);
        expect(plan.body).toMatchObject({ standardCycleTimeSec: 4, expectedDurationSec: proposal.plans[0].proposedQty * 4 });
      } finally {
        await prisma.routing_operation.updateMany({
          where: { routing_operation_id: { in: [id.op10, id.op20] } },
          data: { standard_cycle_time_sec: null, mes_managed: true },
        });
      }
    });

    it('고른 교대보다 예상 소요시간이 길어도 시각은 그 교대 시작~끝이고 PLAN_CYCLE_TIME_CAPACITY_EXCEEDED 경고만 낸다(사용자 2026-12-02)', async () => {
      const orderId = await newOrder('TIME-CAPACITY', shiftDays(planStart, 26));
      // 1개에 1시간 — 야간 12시간을 넘는다.
      await prisma.routing_operation.update({ where: { routing_operation_id: id.op10 }, data: { standard_cycle_time_sec: 3600 } });
      try {
        const proposal = await proposalOf(orderId);
        const planDate = proposal.plans[0].planDate;
        const body = bodyOf(proposal);
        Object.assign(body.plans[0].workOrders[0], { plannedShiftId: Number(id.nightShift) });
        const checked = await revalidate(orderId, body).expect(200);
        expect(checked.body.plans[0].workOrders[0]).toMatchObject({ plannedStartAt: local(planDate, '19:00:00'), plannedEndAt: local(shiftDays(planDate, 1), '07:00:00') });
        expect(checked.body.warnings).toContainEqual(expect.objectContaining({ code: 'PLAN_CYCLE_TIME_CAPACITY_EXCEEDED', field: 'plans[0].workOrders[0].plannedEndAt' }));
        const confirmed = await confirm(orderId, body).expect(200);
        const stored = await prisma.work_order.findFirstOrThrow({
          where: { production_plan_id: BigInt(confirmed.body.plans[0].productionPlanId), routing_operation_id: id.op10 },
        });
        expect(stored.planned_end_at?.toISOString()).toBe(new Date(local(shiftDays(planDate, 1), '07:00:00')).toISOString());
      } finally {
        await prisma.routing_operation.update({ where: { routing_operation_id: id.op10 }, data: { standard_cycle_time_sec: null } });
      }
    });

    it('직접 정한 시각이 비거나 거꾸로거나 계획일 근무일 밖이면 400 이고 재검증도 같은 오류다', async () => {
      const orderId = await newOrder('TIME-BAD', planStart);
      const body = bodyOf(await proposalOf(orderId));
      const [first, second] = body.plans[0].workOrders;
      Object.assign(first, { plannedTimeSourceCode: 'USER', plannedStartAt: local(shiftDays(planStart, 1), '08:00:00'), plannedEndAt: local(shiftDays(planStart, 1), '09:00:00') });
      Object.assign(second, { plannedTimeSourceCode: 'USER', plannedStartAt: local(planStart, '10:00:00'), plannedEndAt: local(planStart, '09:00:00') });
      const response = await confirm(orderId, body).expect(400);
      expect(response.body.errors.map((error: { field: string; code: string }) => [error.field, error.code])).toEqual([
        ['plans[0].workOrders[0].plannedStartAt', 'PLAN_TIME_OUTSIDE_PLAN_DATE'],
        ['plans[0].workOrders[1].plannedEndAt', 'RANGE'],
      ]);
      expect((await revalidate(orderId, body).expect(200)).body.errors).toEqual(response.body.errors);
      Object.assign(first, { plannedStartAt: null, plannedEndAt: null });
      expect((await confirm(orderId, body).expect(400)).body.errors).toEqual(expect.arrayContaining([
        expect.objectContaining({ field: 'plans[0].workOrders[0].plannedStartAt', code: 'REQUIRED' }),
        expect.objectContaining({ field: 'plans[0].workOrders[0].plannedEndAt', code: 'REQUIRED' }),
      ]));
      expect(await prisma.production_plan.count({ where: { production_order_id: orderId } })).toBe(0);
    });

    it('시각 출처를 빼면 계약 가드가 400 이다 — 확정·재검증 모두', async () => {
      const orderId = await newOrder('TIME-NONE', planStart);
      const body = bodyOf(await proposalOf(orderId));
      delete (body.plans[0].workOrders[0] as { plannedTimeSourceCode?: string }).plannedTimeSourceCode;
      delete (body.plans[0] as { planDateSourceCode?: string }).planDateSourceCode;
      for (const response of [await confirm(orderId, body).expect(400), await revalidate(orderId, body).expect(400)]) {
        expect(response.body.errors).toEqual(expect.arrayContaining([
          expect.objectContaining({ field: 'plans[0].planDateSourceCode', code: 'REQUIRED' }),
          expect.objectContaining({ field: 'plans[0].workOrders[0].plannedTimeSourceCode', code: 'REQUIRED' }),
        ]));
      }
    });
  });

  /** 쓰기 흔적 — 제안 조회·거부된 확정 앞뒤로 견준다. 번호 카운터는 전역이다(다른 검사가 동시에 돌지 않는 일꾼 DB 안). */
  async function snapshot() {
    const orders = Object.values(order);
    const [plans, workOrders, counters, idempotency, orderRows] = await Promise.all([
      prisma.production_plan.findMany({ where: { production_order_id: { in: orders } }, select: { production_plan_id: true, version_no: true, status_code: true }, orderBy: { production_plan_id: 'asc' } }),
      prisma.work_order.count({ where: { production_plan: { production_order_id: { in: orders } } } }),
      prisma.numbering_counter.findMany({ select: { numbering_counter_id: true, last_value: true }, orderBy: { numbering_counter_id: 'asc' } }),
      prisma.idempotency_record.count(),
      prisma.production_order.findMany({ where: { production_order_id: { in: orders } }, select: { version_no: true, auto_plan_attempted_at: true }, orderBy: { production_order_id: 'asc' } }),
    ]);
    return { plans, workOrders, counters, idempotency, orderRows };
  }

  async function fixtures(): Promise<void> {
    const user = await prisma.app_user.create({ data: { login_id: `${PREFIX}-USER`, user_name: PREFIX, status_code: 'EMPLOYED' } });
    const role = await prisma.role.create({ data: { role_code: `${PREFIX}-ROLE`, role_name: PREFIX } });
    await prisma.role_permission.createMany({ data: ['W-02-01', 'W-02-02'].map((permission_code) => ({ role_id: role.role_id, permission_code })) });
    await prisma.user_role.create({ data: { app_user_id: user.app_user_id, role_id: role.role_id } });
    const stranger = await prisma.app_user.create({ data: { login_id: `${PREFIX}-STRANGER`, user_name: PREFIX, status_code: 'EMPLOYED' } });
    const strangerRole = await prisma.role.create({ data: { role_code: `${PREFIX}-ROLE-NONE`, role_name: PREFIX } });
    await prisma.user_role.create({ data: { app_user_id: stranger.app_user_id, role_id: strangerRole.role_id } });
    const sign = (userId: bigint): string => `${SESSION_COOKIE}=${app.get(JwtService).sign({ sub: Number(userId), typ: 'session' })}`;
    cookie = sign(user.app_user_id);
    strangerCookie = sign(stranger.app_user_id);

    const entity = await prisma.legal_entity.create({ data: { legal_entity_code: `${PREFIX}-LE`, legal_entity_name: PREFIX, country_code: 'VN', timezone_code: TIMEZONE } });
    const unit = await prisma.business_unit.create({ data: { legal_entity_id: entity.legal_entity_id, business_unit_code: `${PREFIX}-BU`, business_unit_name: PREFIX } });
    const plant = (code: string) => prisma.plant.create({ data: {
      legal_entity_id: entity.legal_entity_id, business_unit_id: unit.business_unit_id, plant_code: `${PREFIX}-${code}`, plant_name: PREFIX, timezone_code: TIMEZONE,
    } });
    id.plant = (await plant('P1')).plant_id;
    id.otherPlant = (await plant('P2')).plant_id;
    await prisma.user_data_scope.create({ data: { app_user_id: user.app_user_id, plant_id: id.plant } });
    const time = (hhmm: string): Date => new Date(`1970-01-01T${hhmm}:00.000Z`);
    await prisma.shift.create({ data: { plant_id: id.plant, shift_code: `${PREFIX}-D`, shift_name: '주간', start_time: time('07:00'), end_time: time('19:00') } });
    id.nightShift = (await prisma.shift.create({ data: {
      plant_id: id.plant, shift_code: `${PREFIX}-N`, shift_name: '야간', start_time: time('19:00'), end_time: time('07:00'), crosses_midnight: true,
    } })).shift_id;
    const uom = await prisma.uom.findFirstOrThrow({ where: { decimal_scale: 0 } });
    id.uom = uom.uom_id;

    const warehouse = async (code: string, type: string) => prisma.warehouse.create({ data: {
      plant_id: id.plant, business_unit_id: unit.business_unit_id, warehouse_code: `${PREFIX}-${code}`, warehouse_name: PREFIX, warehouse_type_code: type, management_level_code: 'LOCATION',
    } });
    const general = await warehouse('WH', 'GENERAL');
    const material = await warehouse('WHM', 'MATERIAL');
    const location = async (warehouseId: bigint, code: string) => (await prisma.location.create({ data: {
      warehouse_id: warehouseId, location_code: `${PREFIX}-${code}`, location_name: PREFIX, location_type_code: 'BIN',
    } })).location_id;
    id.loc1 = await location(general.warehouse_id, 'L1');
    id.loc2 = await location(general.warehouse_id, 'L2');
    id.loc3 = await location(general.warehouse_id, 'L3');
    id.materialLoc = await location(material.warehouse_id, 'LM');
    id.line = (await prisma.production_line.create({ data: {
      plant_id: id.plant, line_code: `${PREFIX}-LN`, line_name: PREFIX,
      default_wip_location_id: id.loc1, default_fg_location_id: id.loc2, default_scrap_location_id: id.loc3,
    } })).production_line_id;
    id.foreignLine = (await prisma.production_line.create({ data: { plant_id: id.otherPlant, line_code: `${PREFIX}-LNF`, line_name: PREFIX } })).production_line_id;
    id.line2 = (await prisma.production_line.create({ data: {
      plant_id: id.plant, line_code: `${PREFIX}-LN2`, line_name: PREFIX,
      default_wip_location_id: id.loc1, default_fg_location_id: id.loc2, default_scrap_location_id: id.loc3,
    } })).production_line_id;
    // 기본 WIP 위치가 자재창고인 라인 — 위치 판정이 제안과 확정에서 같은지 본다.
    id.line3 = (await prisma.production_line.create({ data: {
      plant_id: id.plant, line_code: `${PREFIX}-LN3`, line_name: PREFIX,
      default_wip_location_id: id.materialLoc, default_fg_location_id: id.loc2, default_scrap_location_id: id.loc3,
    } })).production_line_id;
    const equipment = async (code: string, status: string) => (await prisma.equipment.create({ data: {
      plant_id: id.plant, equipment_code: `${PREFIX}-${code}`, equipment_name: PREFIX, equipment_type_code: 'PRESS', status_code: status, production_line_id: id.line,
    } })).equipment_id;
    id.eq1 = await equipment('EQ1', 'IN_SERVICE');
    id.eq2 = await equipment('EQ2', 'IN_SERVICE');
    id.eqDown = await equipment('EQX', 'DISPOSED');
    id.eq3 = (await prisma.equipment.create({ data: {
      plant_id: id.plant, equipment_code: `${PREFIX}-EQ3`, equipment_name: PREFIX, equipment_type_code: 'PRESS', status_code: 'IN_SERVICE', production_line_id: id.line3,
    } })).equipment_id;
    id.mold = (await prisma.mold.create({ data: { plant_id: id.plant, mold_code: `${PREFIX}-MOLD`, mold_name: PREFIX, status_code: 'IN_SERVICE', tool_type_code: 'MOLD' } })).mold_id;
    id.worker = (await prisma.worker.create({ data: {
      worker_no: `${PREFIX}-W1`, worker_name: PREFIX, business_unit_id: unit.business_unit_id, plant_id: id.plant, status_code: 'EMPLOYED',
    } })).worker_id;
    const process10 = await prisma.process.create({ data: { plant_id: id.plant, process_code: `${PREFIX}-PR10`, process_name: '사출', process_type_code: 'MOLDING' } });
    const process20 = await prisma.process.create({ data: { plant_id: id.plant, process_code: `${PREFIX}-PR20`, process_name: '조립', process_type_code: 'PRODUCTION' } });

    const item = async (code: string) => (await prisma.item.create({ data: { item_code: `${PREFIX}-${code}`, item_name: PREFIX, item_type_code: 'FINISHED_GOOD', base_uom_id: id.uom } })).item_id;
    const bom = async (itemId: bigint, version: number, isDefault: boolean) => (await prisma.bom.create({ data: {
      parent_item_id: itemId, bom_code: `${PREFIX}-BOM-${itemId}`, bom_version: version, status_code: 'CONFIRMED', is_default: isDefault,
      effective_from: new Date('2026-01-01T00:00:00.000Z'), base_qty: 1, base_uom_id: id.uom,
    } })).bom_id;
    const routing = async (itemId: bigint, operations: { process: bigint; equipment: boolean; mold: boolean }[]) => {
      const row = await prisma.routing.create({ data: { item_id: itemId, routing_code: `${PREFIX}-RT-${itemId}`, routing_version: 1, status_code: 'CONFIRMED' } });
      const created = [];
      for (const [index, need] of operations.entries()) {
        created.push(await prisma.routing_operation.create({ data: {
          routing_id: row.routing_id, operation_seq: (index + 1) * 10, process_id: need.process, operation_name: `공정${(index + 1) * 10}`,
          equipment_required: need.equipment, mold_required: need.mold,
        } }));
      }
      return { routingId: row.routing_id, operations: created.map((operation) => operation.routing_operation_id) };
    };

    id.itemOk = await item('IT-OK');
    id.bomOld = await bom(id.itemOk, 1, false);
    id.bomOk = await bom(id.itemOk, 2, true);
    const ok = await routing(id.itemOk, [{ process: process10.process_id, equipment: true, mold: true }, { process: process20.process_id, equipment: true, mold: true }]);
    id.routingOk = ok.routingId;
    [id.op10, id.op20] = ok.operations;
    await prisma.routing_operation_dependency.create({ data: { predecessor_operation_id: id.op10, successor_operation_id: id.op20 } });
    await prisma.item_resource_map.createMany({ data: [
      { plant_id: id.plant, item_id: id.itemOk, equipment_id: id.eq1, mold_id: id.mold, is_default: true },
      { plant_id: id.plant, item_id: id.itemOk, process_id: process20.process_id, equipment_id: id.eq2, is_default: true },
    ] });
    const itemNoBom = await item('IT-NOBOM');
    await routing(itemNoBom, [{ process: process20.process_id, equipment: false, mold: false }]);
    const itemNoRouting = await item('IT-NORT');
    await bom(itemNoRouting, 1, true);
    const itemNoLine = await item('IT-NOLINE');
    await bom(itemNoLine, 1, true);
    await routing(itemNoLine, [{ process: process20.process_id, equipment: false, mold: false }]);

    const makeOrder = async (key: string, itemId: bigint, opts: { plantId?: bigint; status?: string; start?: string } = {}) => {
      order[key] = (await prisma.production_order.create({ data: {
        production_order_no: `${PREFIX}-${key}`, business_unit_id: unit.business_unit_id, plant_id: opts.plantId ?? id.plant, item_id: itemId,
        order_qty: 100, uom_id: id.uom, status_code: opts.status ?? 'RECEIVED', planned_start_date: new Date(`${opts.start ?? planStart}T00:00:00.000Z`),
      } })).production_order_id;
    };
    newOrder = async (key: string, start: string) => {
      await makeOrder(key, id.itemOk, { start });
      return order[key];
    };
    await makeOrder('A', id.itemOk);
    await makeOrder('B', itemNoBom);
    await makeOrder('C', itemNoRouting);
    await makeOrder('D', itemNoLine);
    await makeOrder('E', id.itemOk);
    await makeOrder('F', id.itemOk);
    await makeOrder('G', id.itemOk, { status: 'CANCELLED' });
    await makeOrder('H', id.itemOk);
    await makeOrder('J', id.itemOk);
    await makeOrder('K', id.itemOk);
    await makeOrder('L', id.itemOk);
    await makeOrder('M', id.itemOk);
    await makeOrder('N', id.itemOk);
    id.itemL3 = await item('IT-L3');
    await bom(id.itemL3, 1, true);
    await routing(id.itemL3, [{ process: process20.process_id, equipment: true, mold: false }]);
    await prisma.item_resource_map.create({ data: { plant_id: id.plant, item_id: id.itemL3, equipment_id: id.eq3, is_default: true } });
    await makeOrder('P', id.itemL3);
    id.itemChg = await item('IT-CHG');
    id.bomChg = await bom(id.itemChg, 1, true);
    id.routingChg = (await routing(id.itemChg, [{ process: process20.process_id, equipment: false, mold: false }])).routingId;
    await makeOrder('R', id.itemChg);
    const zonePlant = async (code: string, timezone: string) => {
      const created = await prisma.plant.create({ data: {
        legal_entity_id: entity.legal_entity_id, business_unit_id: unit.business_unit_id, plant_code: `${PREFIX}-${code}`, plant_name: PREFIX, timezone_code: timezone,
      } });
      await prisma.user_data_scope.create({ data: { app_user_id: user.app_user_id, plant_id: created.plant_id } });
      return created.plant_id;
    };
    const eastPlant = await zonePlant('PE', 'Pacific/Kiritimati');
    const westPlant = await zonePlant('PW', 'Etc/GMT+12');
    const itemZone = await item('IT-TZ');
    await bom(itemZone, 1, true);
    const zoneRouting = await routing(itemZone, [{ process: process20.process_id, equipment: false, mold: false }]);
    const eastToday = new Intl.DateTimeFormat('en-CA', { timeZone: 'Pacific/Kiritimati', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    await prisma.routing.update({ where: { routing_id: zoneRouting.routingId }, data: { effective_from: new Date(`${eastToday}T00:00:00.000Z`) } });
    await makeOrder('TZE', itemZone, { plantId: eastPlant });
    await makeOrder('TZW', itemZone, { plantId: westPlant });
    await makeOrder('OUT', id.itemOk, { plantId: id.otherPlant });
    const plan = (orderId: bigint, key: string, qty: number, status: string, lineId: bigint | null = null, planDate = planStart) => prisma.production_plan.create({ data: {
      production_order_id: orderId, plan_no: `${PREFIX}-PP-${key}`, plan_date: new Date(`${planDate}T00:00:00.000Z`), planned_qty: qty,
      uom_id: id.uom, bom_id: id.bomOk, routing_id: id.routingOk, status_code: status, confirmed_at: status === 'CONFIRMED' ? new Date() : null,
      planned_line_id: lineId,
    } });
    overOrder = async (key: string) => {
      await makeOrder(key, id.itemOk);
      await plan(order[key], `${key}-1`, 50, 'DRAFT');
      await plan(order[key], `${key}-2`, 60, 'DRAFT', null, shiftDays(planStart, 1));
      return { orderId: order[key] };
    };
    await makeOrder('U', id.itemOk);
    await plan(order.U, 'U1', 100, 'CONFIRMED');
    await plan(order.U, 'U2', 50, 'DRAFT');
    await makeOrder('Q', id.itemOk);
    await plan(order.Q, 'Q', 100, 'DRAFT', null, shiftDays(localToday(), -2));
    draftOrder = async (key: string, date = planStart) => {
      await makeOrder(key, id.itemOk);
      return { orderId: order[key], planId: (await plan(order[key], key, 50, 'DRAFT', null, date)).production_plan_id };
    };
    id.draftE = (await plan(order.E, 'E', 60, 'DRAFT')).production_plan_id;
    await plan(order.F, 'F', 100, 'CONFIRMED');
    const k1 = await plan(order.K, 'K1', 30, 'CONFIRMED');
    id.workOrderK1 = (await prisma.work_order.create({ data: {
      work_order_no: `${PREFIX}-WO-K1`, production_plan_id: k1.production_plan_id, routing_operation_id: id.op10, item_id: id.itemOk,
      order_qty: 30, uom_id: id.uom, status_code: 'PLANNED',
    } })).work_order_id;
    await plan(order.K, 'K2', 50, 'DRAFT');
    await plan(order.M, 'M', 100, 'DRAFT');
    await plan(order.N, 'N', 100, 'DRAFT', id.line2);
  }

  async function cleanup(): Promise<void> {
    if (!prisma) return;
    const calendars = { work_calendar: { calendar_code: { startsWith: PREFIX } } };
    await prisma.work_calendar_day.deleteMany({ where: calendars });
    await prisma.work_calendar_application.deleteMany({ where: calendars });
    await prisma.work_calendar.deleteMany({ where: { calendar_code: { startsWith: PREFIX } } });
    const scope = { production_order: { production_order_no: { startsWith: PREFIX } } };
    const plans = await prisma.production_plan.findMany({ where: scope, select: { production_plan_id: true } });
    const workOrders = await prisma.work_order.findMany({ where: { production_plan_id: { in: plans.map((row) => row.production_plan_id) } }, select: { work_order_id: true } });
    const workOrderIds = workOrders.map((row) => row.work_order_id);
    await prisma.work_order_dependency.deleteMany({ where: { OR: [{ predecessor_work_order_id: { in: workOrderIds } }, { successor_work_order_id: { in: workOrderIds } }] } });
    await prisma.work_order.deleteMany({ where: { work_order_id: { in: workOrderIds } } });
    await prisma.production_plan.deleteMany({ where: scope });
    const orderIds = (await prisma.production_order.findMany({ where: { production_order_no: { startsWith: PREFIX } }, select: { production_order_id: true } })).map((row) => row.production_order_id);
    await prisma.audit_event.deleteMany({ where: { target_type_code: 'PRODUCTION_ORDER', target_id: { in: orderIds } } });
    await prisma.production_order.deleteMany({ where: { production_order_no: { startsWith: PREFIX } } });
    await prisma.item_resource_map.deleteMany({ where: { item: { item_code: { startsWith: PREFIX } } } });
    await prisma.item_production_line.deleteMany({ where: { item: { item_code: { startsWith: PREFIX } } } });
    await prisma.bom.deleteMany({ where: { bom_code: { startsWith: PREFIX } } });
    await prisma.routing_operation_dependency.deleteMany({ where: { predecessor_operation_id: { in: (await prisma.routing_operation.findMany({ where: { routing: { routing_code: { startsWith: PREFIX } } }, select: { routing_operation_id: true } })).map((row) => row.routing_operation_id) } } });
    await prisma.routing_operation.deleteMany({ where: { routing: { routing_code: { startsWith: PREFIX } } } });
    await prisma.routing.deleteMany({ where: { routing_code: { startsWith: PREFIX } } });
    await prisma.item.deleteMany({ where: { item_code: { startsWith: PREFIX } } });
    await prisma.process.deleteMany({ where: { process_code: { startsWith: PREFIX } } });
    await prisma.worker.deleteMany({ where: { worker_no: { startsWith: PREFIX } } });
    await prisma.mold.deleteMany({ where: { mold_code: { startsWith: PREFIX } } });
    await prisma.equipment.deleteMany({ where: { equipment_code: { startsWith: PREFIX } } });
    await prisma.production_line.deleteMany({ where: { line_code: { startsWith: PREFIX } } });
    await prisma.location.deleteMany({ where: { location_code: { startsWith: PREFIX } } });
    await prisma.warehouse.deleteMany({ where: { warehouse_code: { startsWith: PREFIX } } });
    await prisma.shift.deleteMany({ where: { shift_code: { startsWith: PREFIX } } });
    await prisma.operation_policy.deleteMany({ where: { plant: { plant_code: { startsWith: PREFIX } } } });
    const users = await prisma.app_user.findMany({ where: { login_id: { startsWith: `${PREFIX}-` } } });
    const userIds = users.map((row) => row.app_user_id);
    await prisma.user_data_scope.deleteMany({ where: { app_user_id: { in: userIds } } });
    await prisma.user_role.deleteMany({ where: { app_user_id: { in: userIds } } });
    await prisma.idempotency_record.deleteMany({ where: { app_user_id: { in: userIds } } });
    await prisma.role_permission.deleteMany({ where: { role: { role_code: { startsWith: `${PREFIX}-` } } } });
    await prisma.role.deleteMany({ where: { role_code: { startsWith: `${PREFIX}-` } } });
    await prisma.app_user.deleteMany({ where: { login_id: { startsWith: `${PREFIX}-` } } });
    await prisma.plant.deleteMany({ where: { plant_code: { startsWith: PREFIX } } });
    await prisma.business_unit.deleteMany({ where: { business_unit_code: { startsWith: PREFIX } } });
    await prisma.legal_entity.deleteMany({ where: { legal_entity_code: { startsWith: PREFIX } } });
  }
});

function shiftDays(date: string, days: number): string {
  return new Date(new Date(`${date}T00:00:00.000Z`).getTime() + days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function localToday(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
