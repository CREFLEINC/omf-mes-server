import { HttpStatus, Injectable } from '@nestjs/common';

import { ConflictException, ContractException, ERROR_CODE } from '../../common/errors';
import {
  CONSUMED_RELATION, ESTIMATED_ACCURACY, INPUT_TIME_WINDOW, ReconcileBlocker, Tx, WORK_ORDER_FINAL_CLOSE_EVENT, WORK_ORDER_LOT_SOURCE, matchFinalClose,
} from '../../core/lot';
import { enqueueFinalConsumption } from '../../core/inventory-posting';
import { SettledPlan } from '../../core/material-issue/carryover-settle';
import { OutboxService } from '../../core/outbox';
import { PrismaService } from '../../prisma/prisma.service';
import { TransferPlanSettleService } from './close-adjustment/transfer-plan-settle.service';
import { unsettledCancelled } from './cancelled-settlement';
import { WorkOrderClose } from './close-rules';
import { groupsOf, loadFinalCloseFacts } from './final-close-load';
import { WorkOrderCloseService, assertNoOpenSession } from './work-order-close.service';
import { assertVersion, lockWorkOrder } from './work-order-write.service';

/** 최종 마감 방식 — 표 `work_order_final_close.method_code`. LEGACY 는 마이그레이션만 넣는다. */
export type FinalizeMethod = 'MANUAL' | 'AUTO' | 'TRACKING';
/** 최종 마감할 수 있는 마감 전 상태 — 마감(`:close`)이 받는 상태와 같다(FR-007). */
const CLOSABLE = ['IN_PROGRESS', 'COMPLETED', 'SUSPENDED'];

/**
 * W/O 최종 마감(피처 017 FR-006~011·015~021 · contracts §1) — 한 트랜잭션에서 W/O 를 `FOR UPDATE` 로 잡고,
 * 마감 안 됐으면 마감(`:close` 와 같은 효과)을 먼저 하고, 자재 LOT ↔ 생산 LOT 매칭을 만들고, 최종 마감 줄을 넣는다.
 * ⭐ W/O 를 먼저 잡으므로 투입·불량·반납(W/O `FOR SHARE`)은 최종 마감 «앞»에 들어와 재료가 되거나 «뒤»에 와서 거절·귀속 없음이 된다.
 * ⛔ 최종 마감을 취소하는 길은 없다(FR-011). 매칭은 다시 계산하지 않는다(FR-021).
 */
@Injectable()
export class WorkOrderFinalizeService {
  constructor(
    private readonly prisma: PrismaService, private readonly closes: WorkOrderCloseService, private readonly plans: TransferPlanSettleService,
    private readonly outbox: OutboxService,
  ) {}

  /**
   * `POST /production/work-orders/{id}:finalize` — 관리웹 계정. 이미 마감된 W/O 면 본문(판정·처분·사유)은 쓰지 않는다.
   * 취소된 W/O 는 나간 자재를 정산한다(사용자 결정 2026-12-20) — 마감을 거치지 않고 상태도 취소 그대로다.
   */
  async finalize(workOrderId: number, version: number, body: WorkOrderClose, appUserId: number): Promise<number> {
    const done = await this.prisma.$transaction(async (tx) => {
      const locked = await lockWorkOrder(tx, workOrderId);
      assertVersion(locked, version);
      await assertNotYetFinalized(tx, BigInt(workOrderId));
      if (locked.status_code === 'CANCELLED') {
        if ((await unsettledCancelled(tx, [BigInt(workOrderId)])).length === 0) throw stateLocked('취소된 W/O에 사용을 확정할 자재가 없습니다');
      } else if (locked.status_code !== 'CLOSED') {
        if (!CLOSABLE.includes(locked.status_code)) throw stateLocked('자재 사용을 확정할 수 없는 W/O 상태입니다');
        await this.closes.closeForFinalize(tx, workOrderId, version, body, appUserId);
      }
      return this.finalizeWithin(tx, BigInt(workOrderId), 'MANUAL', appUserId);
    }, { timeout: 30_000, maxWait: 10_000 });
    await this.repickReceivers(done.settled, appUserId);
    return done.matched;
  }

  /** 최종 마감 커밋 «뒤» — 닫힌 이관 예정의 받는 W/O 가 모자라면 피킹을 다시 낸다. */
  repickReceivers(settled: readonly SettledPlan[], appUserId?: number): Promise<void> {
    return this.plans.repickReceivers(settled, appUserId ?? null);
  }

  /**
   * 마감된(또는 자재 정산이 남은 취소) W/O 를 호출자의 트랜잭션 안에서 최종 마감한다 — 관리웹·자동 러너·연동 마감이 같은 함수를 쓴다.
   * 열린 세션이 있으면 409 다(자동은 건너뛴다). 만든 매칭 줄 수와 닫은 이관 예정(커밋 뒤 `repickReceivers` 로 넘긴다)을 돌려준다.
   */
  async finalizeWithin(
    tx: Tx, workOrderId: bigint, method: FinalizeMethod, appUserId?: number,
  ): Promise<{ matched: number; settled: SettledPlan[] }> {
    await lockWorkOrder(tx, Number(workOrderId));
    await assertNotYetFinalized(tx, workOrderId);
    await assertNoOpenSession(tx, Number(workOrderId));
    const finalizedAt = new Date();
    // 배포 때 진행 중이던 W/O 의 옛 시각 창 계보(실적 때 만든 것)는 일괄 매칭으로 바꾼다(R-11).
    await tx.lot_relation.deleteMany({
      where: {
        relation_type_code: CONSUMED_RELATION, allocation_method_code: INPUT_TIME_WINDOW,
        lot_lot_relation_target_lot_idTolot: { source_type_code: WORK_ORDER_LOT_SOURCE, source_id: workOrderId },
      },
    });
    const facts = await loadFinalCloseFacts(tx, workOrderId);
    // 대조 대상이면 소모가 실적과 맞고 투입 확인이 끝나야 하고(피처 020 FR-004·016), 반제품 투입이 실적보다 적지 않아야 한다(018 FR-005) —
    // 막힘은 예외라 자동 러너는 건너뛰고,
    // 「마감하고 최종 마감」은 같은 트랜잭션의 마감까지 되돌린다.
    if (facts.reconcile.blockers.length > 0) throw finalCloseBlocked(facts.reconcile.blockers);
    const uomId = (await tx.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId }, select: { uom_id: true } })).uom_id;
    const matches = matchFinalClose(groupsOf(facts), facts.products).filter((match) => match.materialLotId !== match.productLotId);
    if (matches.length > 0) {
      await tx.lot_relation.createMany({
        data: matches.map((match) => ({
          source_lot_id: match.materialLotId, target_lot_id: match.productLotId, relation_type_code: CONSUMED_RELATION,
          relation_qty: match.producedQty, uom_id: uomId, material_qty: match.materialQty, material_uom_id: match.materialUomId,
          source_event_type_code: WORK_ORDER_FINAL_CLOSE_EVENT, source_event_id: workOrderId, allocation_method_code: match.methodCode,
          trace_accuracy_code: ESTIMATED_ACCURACY, occurred_at: finalizedAt, created_by: appUserId ?? null,
        })),
      });
    }
    await tx.work_order_final_close.create({ data: {
      work_order_id: workOrderId, finalized_at: finalizedAt, finalized_by: appUserId === undefined ? null : BigInt(appUserId),
      method_code: method, matched_relation_count: matches.length,
    } });
    // ERP 자재 소모는 W/O 피킹 출고 때가 아니라 여기서 한 번 보낸다(사용자 결정 2026-12-14).
    await enqueueFinalConsumption(tx, this.outbox, workOrderId);
    // 마감한 뒤에도 남은 자재 단계를 안 마쳤으면 여기서 나가는 이관 예정을 닫는다(C안) — 더 넘길 수 없다.
    const settled = await this.plans.within(tx, { from: workOrderId }, 'SENDER_FINALIZED', { appUserId: appUserId ?? null, workerId: null });
    return { matched: matches.length, settled };
  }
}

export const BLOCKED_MESSAGES = {
  ISSUE_CANCEL_PENDING: (lotNos: readonly string[]) =>
    `취소 대기 중인 출고가 있습니다. 출고 취소를 끝내거나 취소 요청을 거둔 뒤 자재 사용을 확정해 주세요. (${lotNos.join(', ')})`,
  CONSUMPTION_MISMATCH: '자재 수량이 실적과 맞지 않습니다. 남는 자재는 반납하거나 사용 후 폐기로, 모자란 자재는 채움으로 맞춘 뒤 자재 사용을 확정해 주세요.',
  INPUT_UNCONFIRMED: (lotNos: readonly string[]) =>
    `투입 확인이 안 된 자재 LOT이 있습니다. 사용하지 않았으면 반납하거나 폐기하고, 사용했으면 투입 확인을 해 주세요. (${lotNos.join(', ')})`,
  RETURN_NOT_RECEIVED: (lotNos: readonly string[]) =>
    `창고가 아직 받지 않은 반납이 있습니다. 창고에서 반납을 받거나 현장 반납을 취소한 뒤 자재 사용을 확정해 주세요. (${lotNos.join(', ')})`,
  // 피처 018 FR-005 — 단위를 바꿀 수 없는 반제품 투입이 있으면 그 사실을 붙인다.
  WIP_INPUT_SHORTAGE: (shortage: string, unconvertible: boolean) => (unconvertible
    ? '반제품 투입 단위를 W/O 단위로 바꿀 수 없습니다. 단위 환산을 등록하거나 반제품 투입 확인으로 메운 뒤 자재 사용을 확정해 주세요.'
    : `반제품 투입이 실적보다 ${shortage} 부족합니다. 반제품 투입 확인으로 메운 뒤 자재 사용을 확정해 주세요.`),
} as const;

/** 409 FINAL_CLOSE_BLOCKED 의 사유 한 줄 — 수량은 재고(반제품은 W/O) 단위 숫자다. */
function reasonOf(blocker: ReconcileBlocker) {
  switch (blocker.code) {
    case 'CONSUMPTION_MISMATCH':
      return { code: blocker.code, items: blocker.items.map((item) => ({ itemId: Number(item.itemId), diffQty: item.diffQty === null ? null : item.diffQty.toNumber(), judgement: item.judgement })) };
    case 'ISSUE_CANCEL_PENDING':
    case 'INPUT_UNCONFIRMED':
    case 'RETURN_NOT_RECEIVED':
      return { code: blocker.code, lotNos: blocker.lotNos };
    case 'WIP_INPUT_SHORTAGE':
      return {
        code: blocker.code, producedQty: blocker.producedQty.toNumber(), wipInputQty: blocker.wipInputQty.toNumber(), shortageQty: blocker.shortageQty.toNumber(),
        ...(blocker.unconvertible ? { uomUnconvertible: true } : {}),
      };
  }
}

function messageOf(blocker: ReconcileBlocker): string {
  switch (blocker.code) {
    case 'ISSUE_CANCEL_PENDING': return BLOCKED_MESSAGES.ISSUE_CANCEL_PENDING(blocker.lotNos);
    case 'CONSUMPTION_MISMATCH': return BLOCKED_MESSAGES.CONSUMPTION_MISMATCH;
    case 'INPUT_UNCONFIRMED': return BLOCKED_MESSAGES.INPUT_UNCONFIRMED(blocker.lotNos);
    case 'RETURN_NOT_RECEIVED': return BLOCKED_MESSAGES.RETURN_NOT_RECEIVED(blocker.lotNos);
    case 'WIP_INPUT_SHORTAGE': return BLOCKED_MESSAGES.WIP_INPUT_SHORTAGE(blocker.shortageQty.toString(), blocker.unconvertible);
  }
}

/** 409 FINAL_CLOSE_BLOCKED — 사유를 모두 싣는다(020 contracts §2 · 018 §5). */
export function finalCloseBlocked(blockers: readonly ReconcileBlocker[]): ConflictException {
  const messages = blockers.map(messageOf);
  return new ConflictException('user', messages.join(' '), { code: 'FINAL_CLOSE_BLOCKED', meta: { reasons: blockers.map(reasonOf) } }, messages);
}

const stateLocked = (message: string) => new ContractException(HttpStatus.BAD_REQUEST, [{ scope: 'screen', code: ERROR_CODE.STATE_LOCKED, message }]);

async function assertNotYetFinalized(tx: Tx, workOrderId: bigint): Promise<void> {
  const row = await tx.work_order_final_close.findUnique({ where: { work_order_id: workOrderId }, select: { work_order_id: true } });
  if (row !== null) throw new ConflictException('user', '이미 자재 사용이 확정된 W/O입니다', { code: 'ALREADY_FINALIZED' });
}

