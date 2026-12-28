import { lockEquipmentOccupancy } from '../../production/work-order/equipment-occupancy';
import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Request } from 'express';

import { ConflictException, ContractException } from '../../common/errors';
import { IdempotencyConflictCode, IdempotencyService } from '../../common/idempotency';
import { idempotencyContextOf } from '../../common/master';
import { assertUpdated } from '../../common/optimistic-lock';
import { PlanningCalendarDay } from '../../core/calendar/working-day';
import { NumberingService } from '../../core/numbering';
import { PrismaService } from '../../prisma/prisma.service';
import { PlanConfirmService, isDuplicateWorkOrderNo } from '../production-plan/plan-confirm.service';
import { PlanDateRow, calendarsOfPlans } from '../production-plan/plan-date-calendar';
import { assertWithinOrder, isPlanCancelled } from '../production-plan/plan-quantity';
import { MOLD_DOUBLE_BOOKED } from '../../production/work-order/mold-occupancy';
import { planSlotOf, sameSlot, takeSequence } from '../production-plan/plan-slot';
import { deleteDrafts, splitChildConflict } from './draft-replace';
import { ExistingDraftAction, draftChoiceErrors } from './plan-set-rules';
import { Proposal, buildProposals } from './proposal-builder';
import { AuditContext, FgOverride, recordDraftsReplaced, recordFgOverrides, recordUserHolidayDates } from './proposal-audit';
import { ProposalConfirmBody, ResolvedPlan, draftRefsOf, quantityDelta, systemDateOf } from './proposal-confirm-check';
import { readProposalFacts } from './proposal-reader';
import {
  AUTO_WORK_ORDER_PLANT_ERROR,
  ORDER_CANCELLED_ERROR,
  ProposalRevalidation,
  proposalChangesOf,
  proposalFor,
  validatePlanInputs,
  revalidateProposal,
} from './proposal-revalidate';
import { ProposalView, proposalView } from './proposal-view';
import { siteToday } from '../routing/routing.service';

/** 계약 `ProductionPlanProposalConfirmResult`. */
export interface ProposalConfirmResult {
  productionOrderId: number;
  outcome: 'CONFIRMED' | 'ALREADY_PROCESSED';
  replacedDrafts: { productionPlanId: number; planNo: string }[];
  plans: {
    proposalPlanKey?: string;
    splitFromPlanKey?: string | null;
    productionPlanId: number;
    planNo: string;
    statusCode: string;
    versionNo: number;
    planDateCalendar: PlanningCalendarDay;
    workOrders: { workOrderId: number; workOrderNo: string; routingOperationId: number }[];
  }[];
}

const DRAFT = 'DRAFT';
const CANCELLED = 'CANCELLED';
const PRODUCTION_PLAN = 'PRODUCTION_PLAN';
const WORK_ORDER = 'WORK_ORDER';
/** 계획 여럿의 확정 전개를 한 트랜잭션에 담는다 — 기본 5초로는 공정이 많은 묶음이 넘칠 수 있다(입고·출고 서비스와 같은 값). */
const TRANSACTION_OPTIONS = { timeout: 15_000, maxWait: 5_000 };
/** 계획번호·W/O 번호 채번 재시도 상한(`plan-confirm.service.ts` 와 같다). */
const NUMBER_RETRY = 3;

interface Numbers {
  planNos: string[];
  workOrderNos: string[];
}

type Checked = { already: true } | { already: false; proposal: Proposal; resolved: ResolvedPlan[] };

/**
 * 계획 제안 — 조회는 계산만 하고(저장·채번·상태 변경·멱등 기록 없음), 확정은 사람이 고른 ERP W/O 하나를 한 트랜잭션으로 저장한다.
 * 조회와 확정은 같은 읽기(`readProposalFacts`)·같은 계산(`buildProposals`)을 쓴다 — 확정은 그것을 잠근 트랜잭션에서 다시 돌려 basis 를 견준다.
 */
@Injectable()
export class PlanProposalService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly numbering: NumberingService,
    private readonly idempotency: IdempotencyService,
    private readonly confirms: PlanConfirmService,
  ) {}

  /**
   * 범위 밖·없는 id 는 제안하지 않고 따로 돌려준다 — 둘을 가르지 않는다. 입력 순서대로, 같은 id 는 한 번.
   * 작성중 계획이 있는 ERP W/O 는 `action` 이 바탕을 정한다 — 이어서(CONTINUE)면 작성중 계획, 아니면 대체할 새 계획.
   */
  async propose(
    productionOrderIds: readonly number[],
    scope: bigint[] | null,
    action: ExistingDraftAction = 'REPLACE',
  ): Promise<{ items: ProposalView[]; notFoundProductionOrderIds: number[] }> {
    const ids = [...new Set(productionOrderIds)].map((id) => BigInt(id));
    const visible = await this.prisma.production_order.findMany({
      where: { production_order_id: { in: ids }, ...(scope === null ? {} : { plant_id: { in: scope } }) },
      select: { production_order_id: true },
    });
    const found = new Set(visible.map((row) => row.production_order_id));
    const now = new Date();
    const proposals = buildProposals(await readProposalFacts(this.prisma, [...found], now), now, action);
    return {
      items: ids.filter((id) => found.has(id)).map((id) => proposalView(proposals.get(id) as Proposal)),
      notFoundProductionOrderIds: ids.filter((id) => !found.has(id)).map(Number),
    };
  }

  /** 저장하지 않는 재검증 — 확정과 같은 판정을 잠그지 않고 돌려 결과를 200 으로 낸다. */
  revalidate(productionOrderId: number, body: ProposalConfirmBody): Promise<ProposalRevalidation> {
    return revalidateProposal(this.prisma, BigInt(productionOrderId), body);
  }

  /**
   * ① 같은 키 재전송은 처음 응답을 재생한다(채번 «전») ② 잠그지 않고 한 번 판정해 거부될 요청이 번호를 쓰지 않게 한다
   * ③ 번호를 트랜잭션 밖에서 뽑는다 ④ 멱등 트랜잭션 안에서 ERP W/O 를 잠그고 다시 판정한 뒤 저장한다. 롤백되면 뽑은 번호는 결번이다.
   */
  async confirm(
    request: Request,
    productionOrderId: number,
    body: ProposalConfirmBody,
    appUserId: number | undefined,
    conflictCode: IdempotencyConflictCode,
  ): Promise<ProposalConfirmResult> {
    const context = idempotencyContextOf(request, HttpStatus.OK, conflictCode);
    const replay = await this.idempotency.replayExisting<ProposalConfirmResult>(context);
    if (replay !== undefined) return replay.body;

    const orderId = BigInt(productionOrderId);
    for (let attempt = 0; ; attempt += 1) {
      const precheck = await this.prisma.$transaction((tx) => this.check(tx, orderId, body), {
        ...TRANSACTION_OPTIONS, isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
      });
      const numbers = precheck.already ? { planNos: [], workOrderNos: [] } : await this.drawNumbers(precheck.proposal, precheck.resolved);
      try {
        const outcome = await this.idempotency.run(context, (tx) => this.confirmLocked(tx, orderId, body, numbers, appUserId, context.key), TRANSACTION_OPTIONS);
        return outcome.body;
      } catch (error) {
        if (!isDuplicateNo(error)) throw error;
        if (attempt >= NUMBER_RETRY) {
          throw new ConflictException('user', '계획번호·MES W/O 번호를 매기지 못했습니다. 다시 시도해 주세요.', { code: 'DUPLICATE_KEY' });
        }
      }
    }
  }

  private async confirmLocked(
    tx: Prisma.TransactionClient,
    orderId: bigint,
    body: ProposalConfirmBody,
    numbers: Numbers,
    appUserId: number | undefined,
    correlationId: string,
  ): Promise<ProposalConfirmResult> {
    await lockEquipmentOccupancy(tx, { productionOrderId: orderId });
    // 잠금 순서는 설비 점유 → 계획 → ERP W/O 다 — 직접 확정과 같은 순서여야 교착하지 않는다.
    // 작성중 계획을 id 순으로 먼저 잠그고 ERP W/O 를 잠근다. 그 사이 새로 생긴 계획은 basis.plans 가 409 로 잡는다.
    await tx.$queryRaw`SELECT 1 FROM planning.production_plan
      WHERE production_order_id = ${orderId} AND status_code <> 'CONFIRMED' ORDER BY production_plan_id FOR UPDATE`;
    await tx.$queryRaw`SELECT 1 FROM planning.production_order WHERE production_order_id = ${orderId} FOR UPDATE`;
    const checked = await this.check(tx, orderId, body);
    if (checked.already) return alreadyProcessed(tx, orderId);
    const needed = checked.resolved.reduce((sum, plan) => sum + plan.operationCount, 0);
    const newPlans = checked.resolved.filter((plan) => plan.proposal.saved === undefined).length;
    // 미리 판정과 잠근 판정 사이에 기준이 바뀌었으면 basis 가 이미 409 를 냈다 — 여기 오면 번호 수가 맞는다.
    if (numbers.workOrderNos.length !== needed || numbers.planNos.length !== newPlans) {
      throw new ConflictException('user', '확정하는 사이 계획이 바뀌었습니다. 다시 시도해 주세요.', { code: 'INVALID_STATE' });
    }

    // 「새로 한다」 — 작성중 계획을 먼저 지운다. 수량 합계는 대체 «후» 기준이다.
    const replaced = body.existingDraftAction === 'REPLACE' ? checked.proposal.drafts : [];
    if (replaced.length > 0) await deleteDrafts(tx, replaced);

    // 모든 계획의 수정을 먼저 반영하고 합계를 한 번 본 뒤 확정한다 — 계획마다 저장·확정을 번갈아 하면 확정의 합계 검사가
    // 아직 고치지 않은 계획을 옛 수량으로 세어, 본문 순서에 따라 같은 요청이 400 이 된다.
    const planNos = [...numbers.planNos];
    const saved: { plan: ResolvedPlan; productionPlanId: bigint; version: number }[] = [];
    for (const plan of checked.resolved) saved.push({ plan, ...(await this.savePlan(tx, checked.proposal, plan, planNos, appUserId)) });
    await assertWithinOrder(tx, orderId, new Prisma.Decimal(0), quantityDelta(checked.resolved).field);

    const workOrderNos = [...numbers.workOrderNos];
    const results: (Omit<ProposalConfirmResult['plans'][number], 'planDateCalendar'> & PlanDateRow)[] = [];
    for (const { plan, productionPlanId, version } of saved) {
      const materials = await this.confirms.materials(tx, Number(productionPlanId));
      const confirmed = await this.confirms.confirmIn(tx, materials, version, workOrderNos.splice(0, plan.operationCount), appUserId, plan.supplements);
      results.push({
        proposalPlanKey: plan.body.proposalPlanKey,
        splitFromPlanKey: plan.body.splitFromPlanKey ?? null,
        ...(await planResult(tx, productionPlanId, confirmed.versionNo)),
      });
    }
    const plans = await withCalendars(tx, results);
    const audit: AuditContext = { orderId, actorId: appUserId, correlationId };
    await recordDraftsReplaced(tx, audit, replaced, saved.map((row) => row.productionPlanId));
    await recordUserHolidayDates(tx, audit, checked.resolved.flatMap((plan, at) => (plan.body.planDateSourceCode === 'USER' && plans[at].planDateCalendar.statusCode === 'HOLIDAY'
      ? [{ productionPlanId: plans[at].productionPlanId, planNo: plans[at].planNo, planDate: plan.body.planDate, systemDate: systemDateOf(checked.proposal, plan.proposal), day: plans[at].planDateCalendar }]
      : [])));
    await recordFgOverrides(tx, audit, fgOverridesOf(checked.proposal, checked.resolved, plans));
    return {
      productionOrderId: Number(orderId),
      outcome: 'CONFIRMED',
      replacedDrafts: replaced.map(({ row }) => ({ productionPlanId: Number(row.production_plan_id), planNo: row.plan_no })),
      plans,
    };
  }

  /** 새 계획은 작성중으로 등록하고, 작성중 계획은 본문 값으로 고친다 — 다음 확정이 둘을 같은 길로 확정한다. */
  private async savePlan(
    tx: Prisma.TransactionClient,
    proposal: Proposal,
    plan: ResolvedPlan,
    planNos: string[],
    appUserId: number | undefined,
  ): Promise<{ productionPlanId: bigint; version: number }> {
    const values = {
      plan_date: new Date(`${plan.body.planDate}T00:00:00.000Z`),
      planned_qty: plan.body.plannedQty,
      bom_id: BigInt(plan.body.bomId),
      routing_id: BigInt(plan.body.routingId),
      planned_line_id: plan.body.plannedLineId === null ? null : BigInt(plan.body.plannedLineId),
      // 판정(`judgeConfirm`)을 지난 계획 교대 — 라인이 없으면 null 이다.
      planned_shift_id: plan.shiftId,
      plan_date_source_code: plan.body.planDateSourceCode,
      ...(plan.body.remarks === undefined ? {} : { remarks: plan.body.remarks }),
      updated_by: appUserId ?? null,
    };
    const saved = plan.proposal.saved;
    const slot = planSlotOf({ lineId: values.planned_line_id, planDate: values.plan_date, shiftId: values.planned_shift_id });
    if (saved === undefined) {
      const created = await tx.production_plan.create({
        data: {
          ...values,
          line_sequence_no: await takeSequence(tx, slot, []),
          production_order_id: proposal.order.production_order_id,
          plan_no: planNos.shift() as string,
          uom_id: proposal.order.uom_id,
          status_code: DRAFT,
          created_by: appUserId ?? null,
        },
        select: { production_plan_id: true, version_no: true },
      });
      return { productionPlanId: created.production_plan_id, version: created.version_no };
    }
    const oldSlot = planSlotOf({ lineId: saved.planned_line_id, planDate: saved.plan_date, shiftId: saved.planned_shift_id });
    const moved = sameSlot(slot, oldSlot) ? {} : { line_sequence_no: await takeSequence(tx, slot, [saved.production_plan_id]) };
    const updated = await tx.production_plan.updateMany({
      where: { production_plan_id: saved.production_plan_id, version_no: saved.version_no, status_code: DRAFT },
      data: { ...values, ...moved, version_no: { increment: 1 } },
    });
    // basis.plans 가 판을 이미 견줬다 — 잠금 밖 경합의 마지막 그물이다.
    assertUpdated(updated.count, 'user', { code: 'VERSION_CONFLICT' });
    return { productionPlanId: saved.production_plan_id, version: saved.version_no + 1 };
  }

  /**
   * 취소 400 → OA 자동 W/O 공장 400 → 이미 처리됨 → 기존 작성중 계획 선택 없음 400 → basis·작성중 계획 판 409 → 지울 작성중 계획의 분할 자식 409 → 본문 검증 400
   * → 금형 중복 409 순.
   * 같은 판정을 잠그지 않고(채번 전) 한 번, 잠근 트랜잭션에서 한 번 한다.
   */
  private async check(client: Prisma.TransactionClient, orderId: bigint, body: ProposalConfirmBody): Promise<Checked> {
    const now = new Date();
    const { facts, proposal } = await proposalFor(client, orderId, body, now);
    if (proposal.order.status_code === CANCELLED) {
      throw new ContractException(HttpStatus.BAD_REQUEST, [ORDER_CANCELLED_ERROR]);
    }
    if (proposal.kind === 'AUTO_WORK_ORDER') throw new ContractException(HttpStatus.BAD_REQUEST, [AUTO_WORK_ORDER_PLANT_ERROR]);
    if (proposal.kind === 'KEEP_CONFIRMED') return { already: true };
    const choice = draftChoiceErrors(draftRefsOf(proposal), body);
    if (choice.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, choice);
    assertUnchanged(proposal, body);
    const pinned = splitChildConflict(proposal, body.existingDraftAction);
    if (pinned !== null) throw new ConflictException('user', pinned, { code: 'INVALID_STATE' });
    const { resolved, errors, moldConflicts } = await validatePlanInputs(client, proposal, facts, body, now);
    if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
    // 고칠 값이 아니라 다른 W/O 와의 충돌이다 — 생산계획 등록·확정과 같은 409 로 낸다. 잠근 판정은 확정 전개가 한 번 더 한다.
    if (moldConflicts.length > 0) throw new ConflictException(null, moldConflicts[0].message, { code: MOLD_DOUBLE_BOOKED, meta: moldConflicts[0].meta });
    return { already: false, proposal, resolved };
  }

  private async drawNumbers(proposal: Proposal, resolved: readonly ResolvedPlan[]): Promise<Numbers> {
    const planNos: string[] = [];
    for (const plan of resolved) {
      if (plan.proposal.saved === undefined) planNos.push(await this.numbering.next(PRODUCTION_PLAN, proposal.order.plant_id, plan.body.planDate));
    }
    const count = resolved.reduce((sum, plan) => sum + plan.operationCount, 0);
    // W/O 번호의 공장 축은 `plan-confirm.service.ts` 와 같이 비운다 — 두 경로가 같은 카운터를 써야 번호가 겹치지 않는다.
    const workOrderNos = count === 0 ? [] : await this.numbering.nextMany(WORK_ORDER, null, siteToday(), count);
    return { planNos, workOrderNos };
  }
}

/** 하나라도 다르면 저장하지 않는다 — 바뀐 기준과 지금 제안을 함께 낸다(화면이 다시 조회하지 않게). */
function assertUnchanged(proposal: Proposal, body: ProposalConfirmBody): void {
  const proposalChanges = proposalChangesOf(proposal, body);
  if (proposalChanges.length === 0) return;
  throw new ConflictException('user', '검토한 뒤 계획 제안의 기준이 바뀌어 확정하지 않았습니다. 바뀐 제안을 검토한 뒤 다시 확정하세요.', {
    code: 'PROPOSAL_CHANGED',
    proposalChanges,
    currentProposal: proposalView(proposal),
  });
}

/** 입고 창고를 바꾼 계획마다 — ERP 원본(SL_CD 창고·입고 위치)과 적용 창고, 만든 W/O 의 완제품 위치. 바꾼 창고는 SL_CD 가 연결된 ERP W/O 에서만 받았다. */
function fgOverridesOf(proposal: Proposal, resolved: readonly ResolvedPlan[], plans: readonly ProposalConfirmResult['plans'][number][]): FgOverride[] {
  const fg = proposal.fg;
  if (fg.kind !== 'ERP_STORAGE_LOCATION') return [];
  return resolved.flatMap((plan, at): FgOverride[] => {
    if (plan.fgOverride === null) return [];
    const fgOf = new Map(plan.body.workOrders.map((workOrder) => [workOrder.routingOperationId, workOrder.defaultFgLocationId]));
    return [{
      productionPlanId: plans[at].productionPlanId,
      planNo: plans[at].planNo,
      erpStorageLocationCode: fg.erpCode,
      erp: { warehouseId: Number(fg.warehouse.id), warehouseCode: fg.warehouse.code, locationId: Number(fg.location.id) },
      applied: { warehouseId: Number(plan.fgOverride.id), warehouseCode: plan.fgOverride.code },
      workOrders: plans[at].workOrders.map((workOrder) => ({ workOrderId: workOrder.workOrderId, defaultFgLocationId: Number(fgOf.get(workOrder.routingOperationId)) })),
    }];
  });
}

/** 확정 계획량이 이미 오더 수량을 채웠다 — 지금의 확정 계획(W/O 가 모두 취소된 것 빼고)과 그 W/O 를 돌려준다. */
async function alreadyProcessed(tx: Prisma.TransactionClient, orderId: bigint): Promise<ProposalConfirmResult> {
  const plans = await tx.production_plan.findMany({
    where: { production_order_id: orderId, status_code: 'CONFIRMED' },
    orderBy: { production_plan_id: 'asc' },
    select: { production_plan_id: true, version_no: true, work_order: { select: { status_code: true } } },
  });
  const live = plans.filter((plan) => !isPlanCancelled(plan.work_order.map((workOrder) => workOrder.status_code)));
  return {
    productionOrderId: Number(orderId),
    outcome: 'ALREADY_PROCESSED',
    replacedDrafts: [],
    plans: await withCalendars(tx, await Promise.all(live.map((plan) => planResult(tx, plan.production_plan_id, plan.version_no)))),
  };
}

/** 확정한 계획일의 판정을 싣는다 — 경고 정보다. 판정에 쓴 칸은 응답에서 뺀다. */
async function withCalendars<T extends PlanDateRow>(tx: Prisma.TransactionClient, results: readonly T[]): Promise<(Omit<T, keyof PlanDateRow> & { planDateCalendar: PlanningCalendarDay })[]> {
  const days = await calendarsOfPlans(tx, results);
  return results.map(({ production_order_id: _order, planned_line_id: _line, plan_date: _date, ...result }, index) => ({ ...result, planDateCalendar: days[index] }));
}

async function planResult(tx: Prisma.TransactionClient, productionPlanId: bigint, versionNo: number) {
  const plan = await tx.production_plan.findUniqueOrThrow({
    where: { production_plan_id: productionPlanId },
    select: {
      plan_no: true,
      status_code: true,
      production_order_id: true,
      planned_line_id: true,
      plan_date: true,
      work_order: {
        orderBy: { routing_operation: { operation_seq: 'asc' } },
        select: { work_order_id: true, work_order_no: true, routing_operation_id: true },
      },
    },
  });
  return {
    productionPlanId: Number(productionPlanId),
    planNo: plan.plan_no,
    statusCode: plan.status_code,
    versionNo,
    production_order_id: plan.production_order_id,
    planned_line_id: plan.planned_line_id,
    plan_date: plan.plan_date,
    workOrders: plan.work_order.map((workOrder) => ({
      workOrderId: Number(workOrder.work_order_id),
      workOrderNo: workOrder.work_order_no,
      routingOperationId: Number(workOrder.routing_operation_id),
    })),
  };
}

function isDuplicateNo(error: unknown): boolean {
  if (isDuplicateWorkOrderNo(error)) return true;
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') return false;
  const target = (error.meta ?? {}).target;
  return Array.isArray(target) && target.includes('plan_no');
}
