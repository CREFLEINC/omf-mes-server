import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Request } from 'express';

import { recordTerminalWorkerAudit } from '../../../audit/terminal-worker-audit';
import { IdempotencyConflictCode, IdempotencyService } from '../../../common/idempotency';
import { idempotencyContextOf } from '../../../common/master';
import { SettleReason, SettledPlan, lockSenderPlans, settleCarryover } from '../../../core/material-issue/carryover-settle';
import { MaterialIssueRepicker } from '../../../core/material-issue/repick';
import { NumberingService } from '../../../core/numbering';
import { PrismaService } from '../../../prisma/prisma.service';
import { loadFinalCloseFacts } from '../final-close-load';
import { CloseAdjustmentActor, assertKindAllowed } from './close-adjustment-actor';
import { ADJUSTMENT_KIND } from './close-adjustment-rules';
import { repickWorkOrderRequests } from './close-adjustment-transfer';
import { isUsedUp } from './leftover';

const TRANSFER_PLAN_DOCUMENT = 'WORK_ORDER_TRANSFER_PLAN';
const ZERO = new Prisma.Decimal(0);

/** 계약 `TransferPlanSettled`. */
export interface TransferPlanSettledRow {
  transferPlanId: number;
  toWorkOrderId: number;
  toWorkOrderNo: string;
  itemId: number;
  itemCode: string;
  plannedQty: number;
  transferredQty: number;
  shortQty: number;
  uomCode: string;
}

/**
 * 이관 예정 확정(C안 · 사용자 결정 2026-12-10). API 는 POP 「남은 자재」 단계 [마침] — 이 W/O 에서 나가는 살아 있는 예정을 닫는다.
 * 작업 시작·취소·마감·최종 마감은 자기 트랜잭션에서 `within` 으로 닫고 커밋 뒤 `repickReceivers` 를 부른다.
 * 닫은 뒤 받는 W/O 의 요청이 실제 이관만으로 모자라면 피킹 지시를 다시 낸다.
 */
@Injectable()
export class TransferPlanSettleService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly idempotency: IdempotencyService,
    private readonly numbering: NumberingService,
    private readonly repicker: MaterialIssueRepicker,
  ) {}

  async settleStepDone(
    request: Request, workOrderId: number, actor: CloseAdjustmentActor, conflictCode: IdempotencyConflictCode,
  ): Promise<{ items: TransferPlanSettledRow[] }> {
    assertKindAllowed(ADJUSTMENT_KIND.TRANSFER, actor);
    const id = BigInt(workOrderId);
    if ((await this.prisma.work_order.count({ where: { work_order_id: id } })) === 0) throw new NotFoundException('없는 MES W/O 입니다.');
    const context = idempotencyContextOf(request, HttpStatus.OK, conflictCode);
    const replay = await this.idempotency.replayExisting<{ items: TransferPlanSettledRow[] }>(context);
    if (replay !== undefined) return replay.body;
    let settled: SettledPlan[] = [];
    const result = (await this.idempotency.run(context, async (tx) => {
      settled = await this.within(tx, { from: id }, 'STEP_DONE', { appUserId: actor.appUserId ?? null, workerId: actor.workerId ?? null });
      if (actor.terminalAudit !== undefined) {
        for (const plan of settled) {
          await recordTerminalWorkerAudit(tx, { actor: actor.terminalAudit, targetTypeCode: TRANSFER_PLAN_DOCUMENT, targetId: plan.planId, eventTypeCode: 'SETTLE' });
        }
      }
      return { items: await settledRows(tx, settled) };
    })).body;
    await this.repickReceivers(settled, actor.appUserId ?? null);
    return result;
  }

  within(
    tx: Prisma.TransactionClient, scope: { from: bigint } | { to: bigint }, reason: SettleReason,
    actor: { appUserId: number | null; workerId: bigint | null },
  ): Promise<SettledPlan[]> {
    return settleCarryover(tx, scope, reason, actor);
  }

  /**
   * 보내는 W/O 마감 — 남은 것이 없는 품목의 나가는 예정만 닫는다(#537). 남은 자재 단계에서 할 일이 없어 [마침] 이 오지 않는데,
   * 받는 W/O 가 이미 시작했으면 닫을 계기가 더 없다. 남은 품목은 그대로 두어 그 단계가 이관·반납을 받는다.
   */
  async usedUpWithin(tx: Prisma.TransactionClient, workOrderId: bigint, actor: { appUserId: number | null; workerId: bigint | null }): Promise<SettledPlan[]> {
    const plans = await tx.work_order_transfer_plan.findMany({ where: { from_work_order_id: workOrderId, status_code: 'PLANNED' }, select: { item_id: true } });
    if (plans.length === 0) return [];
    // 같은 품목의 마지막 두 봉지를 두 단말이 함께 처리해도 뒤의 것이 앞의 것을 보고 닫는다 — 남은 양을 읽기 «전»에 줄을 세운다.
    await lockSenderPlans(tx, workOrderId);
    const facts = await loadFinalCloseFacts(tx, workOrderId);
    const itemIds = plans.map((plan) => plan.item_id).filter((itemId) => isUsedUp(facts, itemId));
    return itemIds.length === 0 ? [] : settleCarryover(tx, { from: workOrderId, itemIds }, 'STEP_DONE', actor);
  }

  /**
   * 마감한 «뒤»의 폐기·반납·이관으로 남은 것이 없어진 품목의 나가는 예정을 닫는다(#537) — 「나중에」로 미뤘거나 관리웹에서 마감하면
   * [마침] 이 오지 않는다. 마감 전이면 닫지 않는다(마감이 닫는다). W/O 를 `FOR SHARE` 로 잡은 트랜잭션에서 기록을 넣은 뒤 부른다.
   */
  async usedUpAfterClose(tx: Prisma.TransactionClient, workOrderIds: readonly bigint[], actor: { appUserId: number | null; workerId: bigint | null }): Promise<SettledPlan[]> {
    const closed = await tx.work_order.findMany({
      where: { work_order_id: { in: [...workOrderIds] }, status_code: 'CLOSED' }, select: { work_order_id: true }, orderBy: { work_order_id: 'asc' },
    });
    const settled: SettledPlan[] = [];
    for (const { work_order_id: id } of closed) settled.push(...await this.usedUpWithin(tx, id, actor));
    return settled;
  }

  /** 커밋 «뒤»에 부른다 — 채번이 트랜잭션 밖이다. 받는 쪽이 닫힌(RECEIVER_CLOSED) 확정은 넘기지 않는다. */
  async repickReceivers(plans: readonly SettledPlan[], appUserId: number | null): Promise<void> {
    const deps = { prisma: this.prisma, numbering: this.numbering, repicker: this.repicker };
    for (const to of new Set(plans.map((plan) => plan.toWorkOrderId))) await repickWorkOrderRequests(deps, to, appUserId);
  }
}

async function settledRows(db: Prisma.TransactionClient, plans: readonly SettledPlan[]): Promise<TransferPlanSettledRow[]> {
  if (plans.length === 0) return [];
  const [orders, items, uoms] = await Promise.all([
    db.work_order.findMany({ where: { work_order_id: { in: plans.map((plan) => plan.toWorkOrderId) } }, select: { work_order_id: true, work_order_no: true } }),
    db.item.findMany({ where: { item_id: { in: plans.map((plan) => plan.itemId) } }, select: { item_id: true, item_code: true } }),
    db.uom.findMany({ where: { uom_id: { in: plans.map((plan) => plan.uomId) } }, select: { uom_id: true, uom_code: true } }),
  ]);
  return plans.map((plan) => ({
    transferPlanId: Number(plan.planId),
    toWorkOrderId: Number(plan.toWorkOrderId),
    toWorkOrderNo: orders.find((row) => row.work_order_id === plan.toWorkOrderId)?.work_order_no ?? '',
    itemId: Number(plan.itemId),
    itemCode: items.find((row) => row.item_id === plan.itemId)?.item_code ?? '',
    plannedQty: plan.plannedQty.toNumber(),
    transferredQty: plan.transferredQty.toNumber(),
    shortQty: Prisma.Decimal.max(plan.plannedQty.minus(plan.transferredQty), ZERO).toNumber(),
    uomCode: uoms.find((row) => row.uom_id === plan.uomId)?.uom_code ?? '',
  }));
}
