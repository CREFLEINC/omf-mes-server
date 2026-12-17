import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { toDateString } from '../../../common/master';
import { DocumentStateService } from '../../../core/document-state';
import { PrismaService } from '../../../prisma/prisma.service';
import { PlanPostponeRequest, PlanPostponeResult, postponePlans } from './postpone-apply';
import { planPostpone, PostponeMove, PostponePlan } from './postpone-planner';

/** 계약 `PlanPostponePreviewRequest`. */
export interface PlanPostponePreviewRequest {
  workingDays: number;
}

/** 계약 `PlanPostponePreview`. */
export type PlanPostponePreview = ReturnType<typeof previewView>;

const idOf = (id: bigint | null): number | null => (id === null ? null : Number(id));

@Injectable()
export class PlanPostponeService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly documentState: DocumentStateService,
  ) {}

  async preview(productionPlanId: number, workingDays: number): Promise<PlanPostponePreview> {
    return previewView(await planPostpone(this.prisma, BigInt(productionPlanId), workingDays), workingDays);
  }

  /** 멱등 처리의 트랜잭션 안에서 부른다 — 같은 키 재전송은 처음 응답을 재생해 다시 밀지 않는다. */
  postpone(tx: Prisma.TransactionClient, productionPlanId: number, body: PlanPostponeRequest, actorId: number | undefined, correlationId: string): Promise<PlanPostponeResult> {
    return postponePlans(tx, this.documentState, productionPlanId, body, actorId, correlationId);
  }
}

export function previewView(plan: PostponePlan, workingDays: number) {
  return {
    productionLineId: idOf(plan.lineId),
    workingDays,
    plans: plan.moves.map(moveView),
    stayed: plan.stayed.map((stay) => ({
      productionPlanId: Number(stay.plan.production_plan_id),
      planNo: stay.plan.plan_no,
      planDate: stay.planDate,
      plannedShiftId: idOf(stay.plan.planned_shift_id),
      reasonCode: stay.reasonCode,
    })),
    blockers: plan.blockers.map((blocker) => ({ productionPlanId: idOf(blocker.planId), code: blocker.code, message: blocker.message })),
  };
}

function moveView(move: PostponeMove) {
  const { plan } = move;
  const order = plan.production_order;
  const dueDate = toDateString(order.due_date);
  return {
    productionPlanId: Number(plan.production_plan_id),
    versionNo: plan.version_no,
    planNo: plan.plan_no,
    statusCode: plan.status_code,
    productionOrderId: Number(order.production_order_id),
    productionOrderNo: order.production_order_no,
    erpOrderNo: order.erp_order_no,
    itemId: Number(order.item.item_id),
    itemCode: order.item.item_code,
    itemName: order.item.item_name,
    plannedShiftId: idOf(plan.planned_shift_id),
    fromDate: move.fromDate,
    toDate: move.toDate,
    workOrderCount: move.workOrders.length,
    releasedWorkOrderCount: move.workOrders.filter((work) => work.row.status_code === 'RELEASED').length,
    materialIssued: move.materialIssued,
    dueDate,
    dueDateExceeded: dueDate !== null && move.toDate !== null && move.toDate > dueDate,
  };
}
