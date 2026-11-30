import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ConflictException, ContractException, ERROR_CODE } from '../../common/errors';
import {
  CONSUMED_RELATION, ESTIMATED_ACCURACY, INPUT_TIME_WINDOW, ReconcileBlocker, Tx, WORK_ORDER_LOT_SOURCE, matchFinalClose,
} from '../../core/lot';
import { PrismaService } from '../../prisma/prisma.service';
import { CORRECT_APPROVAL_TARGET_TYPE, CORRECT_APPROVAL_TYPE } from '../production-result/production-result-approval.service';
import { WorkOrderClose } from './close-rules';
import { groupsOf, loadFinalCloseFacts } from './final-close-load';
import { WorkOrderCloseService, assertNoOpenSession } from './work-order-close.service';
import { assertVersion, lockWorkOrder } from './work-order-write.service';

/** 최종 마감 방식 — 표 `work_order_final_close.method_code`. LEGACY 는 마이그레이션만 넣는다. */
export type FinalizeMethod = 'MANUAL' | 'AUTO' | 'TRACKING';
export const WORK_ORDER_FINAL_CLOSE_EVENT = 'WORK_ORDER_FINAL_CLOSE';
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
  constructor(private readonly prisma: PrismaService, private readonly closes: WorkOrderCloseService) {}

  /** `POST /production/work-orders/{id}:finalize` — 관리웹 계정. 이미 마감된 W/O 면 본문(판정·처분·사유)은 쓰지 않는다. */
  async finalize(workOrderId: number, version: number, body: WorkOrderClose, appUserId: number): Promise<number> {
    return this.prisma.$transaction(async (tx) => {
      const locked = await lockWorkOrder(tx, workOrderId);
      assertVersion(locked, version);
      await assertNotYetFinalized(tx, BigInt(workOrderId));
      if (locked.status_code !== 'CLOSED') {
        if (!CLOSABLE.includes(locked.status_code)) {
          throw new ContractException(HttpStatus.BAD_REQUEST, [{ scope: 'screen', code: ERROR_CODE.STATE_LOCKED, message: '최종 마감할 수 없는 작업지시 상태입니다' }]);
        }
        await this.closes.closeForFinalize(tx, workOrderId, version, body, appUserId);
      }
      return this.finalizeWithin(tx, BigInt(workOrderId), 'MANUAL', appUserId);
    }, { timeout: 30_000, maxWait: 10_000 });
  }

  /**
   * 마감된 W/O 를 호출자의 트랜잭션 안에서 최종 마감한다 — 관리웹·자동 러너·연동 마감이 같은 함수를 쓴다.
   * 열린 세션·승인 대기 실적 정정이 있으면 409 다(자동은 건너뛴다). 만든 매칭 줄 수를 돌려준다.
   */
  async finalizeWithin(tx: Tx, workOrderId: bigint, method: FinalizeMethod, appUserId?: number): Promise<number> {
    await lockWorkOrder(tx, Number(workOrderId));
    await assertNotYetFinalized(tx, workOrderId);
    await assertNoOpenSession(tx, Number(workOrderId));
    await assertNoPendingCorrection(tx, workOrderId);
    const finalizedAt = new Date();
    // 배포 때 진행 중이던 W/O 의 옛 시각 창 계보(실적 때 만든 것)는 일괄 매칭으로 바꾼다(R-11).
    await tx.lot_relation.deleteMany({
      where: {
        relation_type_code: CONSUMED_RELATION, allocation_method_code: INPUT_TIME_WINDOW,
        lot_lot_relation_target_lot_idTolot: { source_type_code: WORK_ORDER_LOT_SOURCE, source_id: workOrderId },
      },
    });
    const facts = await loadFinalCloseFacts(tx, workOrderId);
    // 대조 대상이면 소모가 실적과 맞고 투입 확인이 끝나야 한다(피처 020 FR-004·016) — 막힘은 예외라 자동 러너는 건너뛰고,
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
    return matches.length;
  }
}

export const BLOCKED_MESSAGES = {
  CONSUMPTION_MISMATCH: '자재 수량이 실적과 맞지 않습니다 — 남는 자재는 반납하거나 사용 후 폐기로, 모자란 자재는 채움으로 맞춘 뒤 최종 마감하세요.',
  INPUT_UNCONFIRMED: (lotNos: readonly string[]) =>
    `투입 확인 안 된 자재 LOT 이 있습니다 — 쓰지 않았으면 반납·폐기하고, 썼으면 투입 확인하세요. (${lotNos.join(', ')})`,
} as const;

/** 409 FINAL_CLOSE_BLOCKED — 사유를 모두 싣는다(contracts §2). 수량은 재고 단위 숫자다. */
export function finalCloseBlocked(blockers: readonly ReconcileBlocker[]): ConflictException {
  const reasons = blockers.map((blocker) => (blocker.code === 'CONSUMPTION_MISMATCH'
    ? { code: blocker.code, items: blocker.items.map((item) => ({ itemId: Number(item.itemId), diffQty: item.diffQty === null ? null : item.diffQty.toNumber(), judgement: item.judgement })) }
    : { code: blocker.code, lotNos: blocker.lotNos }));
  const message = blockers.map((blocker) => (blocker.code === 'CONSUMPTION_MISMATCH' ? BLOCKED_MESSAGES.CONSUMPTION_MISMATCH : BLOCKED_MESSAGES.INPUT_UNCONFIRMED(blocker.lotNos))).join(' ');
  return new ConflictException('user', message, { code: 'FINAL_CLOSE_BLOCKED', meta: { reasons } });
}

async function assertNotYetFinalized(tx: Tx, workOrderId: bigint): Promise<void> {
  const row = await tx.work_order_final_close.findUnique({ where: { work_order_id: workOrderId }, select: { work_order_id: true } });
  if (row !== null) throw new ConflictException('user', '이미 최종 마감된 작업지시입니다', { code: 'ALREADY_FINALIZED' });
}

/** 승인 대기 중인 실적 정정이 있으면 최종 마감하지 않는다 — 승인되면 생산 수량이 바뀐다(명세 경계 상황). */
export async function pendingCorrectionCount(db: Pick<Prisma.TransactionClient, '$queryRaw'>, workOrderId: bigint): Promise<number> {
  const rows = await db.$queryRaw<{ n: bigint }[]>`
    SELECT COUNT(*) AS n FROM app.approval_request ar
      JOIN production.production_result pr ON pr.production_result_id = ar.target_id
     WHERE ar.target_type_code = ${CORRECT_APPROVAL_TARGET_TYPE} AND ar.approval_type_code = ${CORRECT_APPROVAL_TYPE}
       AND ar.status_code = 'PENDING' AND pr.work_order_id = ${workOrderId}`;
  return Number(rows[0]?.n ?? 0);
}

async function assertNoPendingCorrection(tx: Tx, workOrderId: bigint): Promise<void> {
  const pending = await pendingCorrectionCount(tx, workOrderId);
  if (pending === 0) return;
  throw new ConflictException('user', `승인 대기 중인 실적 정정이 ${pending}건 있습니다 — 승인·반려 뒤 최종 마감하세요`, {
    code: ERROR_CODE.APPROVAL_IN_PROGRESS, meta: { pendingCount: pending },
  });
}
