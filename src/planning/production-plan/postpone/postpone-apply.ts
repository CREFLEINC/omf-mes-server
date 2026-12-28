import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ConflictException, ContractException, ERROR_CODE, field, one } from '../../../common/errors';
import { assertUpdated } from '../../../common/optimistic-lock';
import { DocumentStateService } from '../../../core/document-state';
import { refreshRequestDeadlines } from '../../../core/material-issue/request-deadline-refresh';
import { assertEquipmentOccupancy, lockEquipmentOccupancy } from '../../../production/work-order/equipment-occupancy';
import { assertMoldOccupancy } from '../../../production/work-order/mold-occupancy';
import { recordPlansPostponed } from '../../plan-proposal/proposal-audit';
import { planSlotOf, takeSequence } from '../plan-slot';
import { rescheduleIssueRequests } from './postpone-issue-requests';
import { planPostpone, PostponeMove } from './postpone-planner';

/** 계약 `PlanPostponeRequest`. */
export interface PlanPostponeRequest {
  workingDays: number;
  reason: string;
  plans: { productionPlanId: number; versionNo: number }[];
}

/** 계약 `PlanPostponeResult`. */
export interface PlanPostponeResult {
  plans: { productionPlanId: number; planNo: string; fromDate: string; toDate: string; versionNo: number }[];
}

const VERSION_CONFLICT = 'VERSION_CONFLICT';
/** 금형은 409(meta 를 실은 원래 판정이 낸다), 나머지 막힘은 400 screen 이다(계약). */
const CONFLICT_CODES = ['MOLD_DOUBLE_BOOKED'];

/**
 * 계획 밀기 — 미리 보기와 같은 판정(`planPostpone`)을 잠근 뒤 다시 하고, 미리 본 계획·판과 같을 때만 계획일과 W/O 시각을 옮긴다.
 * ⛔ 잠금 순서는 계획 확정과 같다 — 설비 점유 자물쇠 → 계획·W/O 행 → 칸 자물쇠(`takeSequence`). 같은 라인의 밀기는 라인 자물쇠로 줄 세운다.
 */
export async function postponePlans(
  tx: Prisma.TransactionClient,
  documentState: DocumentStateService,
  productionPlanId: number,
  body: PlanPostponeRequest,
  actorId: number | undefined,
  correlationId: string,
): Promise<PlanPostponeResult> {
  const reason = body.reason.trim();
  if (reason === '') throw one(field('reason', ERROR_CODE.REQUIRED, '미는 사유를 입력하세요.'));
  const bodyIds = body.plans.map((plan) => BigInt(plan.productionPlanId));
  if (new Set(bodyIds.map(String)).size !== bodyIds.length) throw one(field('plans', ERROR_CODE.INVALID, '같은 계획을 두 번 실었습니다.'));

  const planId = BigInt(productionPlanId);
  await lockEquipmentOccupancy(tx, { productionPlanId: planId });
  const head = await tx.production_plan.findUnique({ where: { production_plan_id: planId }, select: { planned_line_id: true } });
  if (head?.planned_line_id != null) {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`production-plan-postpone:${String(head.planned_line_id)}`}, 0))::text`;
  }
  const lockIds = [...new Set([planId, ...bodyIds])].sort((a, b) => Number(a - b));
  await tx.$queryRaw`SELECT 1 FROM planning.production_plan WHERE production_plan_id = ANY(${lockIds}::bigint[]) ORDER BY production_plan_id FOR UPDATE`;
  await tx.$queryRaw`SELECT 1 FROM production.work_order WHERE production_plan_id = ANY(${lockIds}::bigint[]) ORDER BY work_order_id FOR UPDATE`;

  const plan = await planPostpone(tx, planId, body.workingDays);
  const screen = (codes: (code: string) => boolean) => plan.blockers.filter((blocker) => codes(blocker.code));
  const locked = screen((code) => code === ERROR_CODE.STATE_LOCKED);
  if (locked.length > 0) throw screenError(locked);
  const sent = body.plans.map((row) => `${row.productionPlanId}:${row.versionNo}`).sort();
  const current = plan.moves.map((move) => `${move.plan.production_plan_id}:${move.plan.version_no}`).sort();
  if (sent.join() !== current.join()) {
    throw new ConflictException('user', '미리 본 뒤 밀릴 계획이 바뀌었습니다. 다시 미리 보세요.', { code: VERSION_CONFLICT });
  }
  const rejected = screen((code) => !CONFLICT_CODES.includes(code));
  if (rejected.length > 0) throw screenError(rejected);

  const moves = plan.moves as (PostponeMove & { toDate: string })[];
  for (const move of moves) await apply(tx, move, actorId);
  // 밀린 계획은 새 칸에서 앞뒤를 지킨 채 제자리 계획의 뒤에 선다 — 아직 놓지 않은 밀린 계획의 옛 번호는 세지 않는다.
  const unplaced = moves.map((move) => move.plan.production_plan_id);
  for (const move of moves) {
    const slot = planSlotOf({ lineId: plan.lineId, planDate: new Date(`${move.toDate}T00:00:00.000Z`), shiftId: move.plan.planned_shift_id });
    const sequenceNo = await takeSequence(tx, slot, unplaced);
    await tx.production_plan.update({ where: { production_plan_id: move.plan.production_plan_id }, data: { line_sequence_no: sequenceNo } });
    unplaced.shift();
    for (const work of move.workOrders) {
      await assertEquipmentOccupancy(tx, work.row.work_order_id);
      await assertMoldOccupancy(tx, work.row.work_order_id);
    }
  }
  // 판정과 원래 함수가 갈리면(그사이 바뀐 자리) 판정을 따른다 — 막힌 채로 저장하지 않는다.
  const [conflict] = screen((code) => CONFLICT_CODES.includes(code));
  if (conflict !== undefined) throw new ConflictException(null, conflict.message, { code: conflict.code });

  await rescheduleIssueRequests(tx, documentState, moves, actorId);
  await refreshRequestDeadlines(tx, moves.flatMap((move) => move.workOrders.map((work) => work.row.work_order_id)), actorId ?? null);
  await recordPlansPostponed(tx, { actorId, correlationId }, reason, planId, body.workingDays, moves.map((move) => ({
    productionOrderId: move.plan.production_order.production_order_id,
    productionPlanId: Number(move.plan.production_plan_id),
    planNo: move.plan.plan_no,
    fromDate: move.fromDate,
    toDate: move.toDate,
  })));
  return {
    plans: moves.map((move) => ({
      productionPlanId: Number(move.plan.production_plan_id),
      planNo: move.plan.plan_no,
      fromDate: move.fromDate,
      toDate: move.toDate,
      versionNo: move.plan.version_no + 1,
    })),
  };
}

/** 계획일과 W/O 계획 시각만 옮긴다 — 번호·상태·LOT·4M·날짜 출처는 그대로다. 판은 하나씩 올린다. */
async function apply(tx: Prisma.TransactionClient, move: PostponeMove & { toDate: string }, actorId: number | undefined): Promise<void> {
  const updatedBy = actorId === undefined ? null : BigInt(actorId);
  const plan = await tx.production_plan.updateMany({
    where: { production_plan_id: move.plan.production_plan_id, version_no: move.plan.version_no },
    data: { plan_date: new Date(`${move.toDate}T00:00:00.000Z`), version_no: { increment: 1 }, updated_by: updatedBy },
  });
  assertUpdated(plan.count, 'user', { code: VERSION_CONFLICT });
  for (const work of move.workOrders) {
    const updated = await tx.work_order.updateMany({
      where: { work_order_id: work.row.work_order_id, version_no: work.row.version_no },
      data: { planned_start_at: work.newStart, planned_end_at: work.newEnd, version_no: { increment: 1 }, updated_by: updatedBy },
    });
    assertUpdated(updated.count, 'user', { code: VERSION_CONFLICT });
  }
}

function screenError(blockers: readonly { code: string; message: string }[]): ContractException {
  return new ContractException(HttpStatus.BAD_REQUEST, blockers.map((blocker) => ({ scope: 'screen' as const, code: blocker.code, message: blocker.message })));
}
