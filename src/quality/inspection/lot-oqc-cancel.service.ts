import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { TerminalWorkerAuditActor, recordTerminalWorkerAudit } from '../../audit/terminal-worker-audit';
import { DocumentIssueWriteService } from '../../app/document-issue/document-issue-write.service';
import { ConflictException } from '../../common/errors';
import { IdempotencyContext, IdempotencyService } from '../../common/idempotency';
import { DocumentStateService } from '../../core/document-state';
import { InventoryPostingService } from '../../core/inventory-posting';
import { LotQualityStatusService } from '../../core/lot';
import { removeResultDefectsWithin } from './inspection-rejection-defects';
import { recordInspectionRequestEvent } from './inspection-request-event';
import { CONFIRMED } from './inspection-rules';
import { resultSummaryWithin } from './iqc-inbound-lot-result';
import { lockLotOqcRemovalWithin, undoLotOqcRemovalWithin } from './lot-oqc-cancel-removal';
import { LOT_OQC_CANCEL_BLOCKED_MESSAGE, lotOqcCancelBlocked } from './lot-oqc-cancel-rules';
import { LotOqcLabelView } from './lot-oqc-labels';
import { RETEST_ACTION } from './lot-oqc-retest';
import { OQC } from './oqc-lot-result';

type Tx = Prisma.TransactionClient;

/** 계약 `LotOqcCancelResult`. */
export interface LotOqcCancelView {
  inspectionResultId: number;
  lotId: number;
  lotNo: string;
  lotStatusCode: string;
  cancelledNonconformanceNo: string | null;
  cancelledAt: string;
  /** 없어진 불량 LOT — 뺀 적이 없는 판정이면 null. */
  voidedLot: { lotId: number; lotNo: string } | null;
  /** 수량이 되돌아가 다시 뽑을 라벨. */
  labels: LotOqcLabelView[];
}

const RESULT_SOURCE = 'INSPECTION_RESULT';
/** 판정 전 LOT 상태 → 그 상태로 되돌리는 전이. */
const RESTORE_ACTION: Readonly<Record<string, string>> = {
  NORMAL: 'lot-oqc-cancelled-normal', INSPECTION_PENDING: 'lot-oqc-cancelled-pending', DEFECTIVE: 'lot-oqc-cancelled-defective',
};
const RESULT_SELECT = {
  inspection_result_id: true, inspection_request_id: true, status_code: true, confirmed_at: true,
  inspection_request: { select: { lot_id: true, status_code: true, requested_at: true, lot: { select: { lot_no: true } } } },
} satisfies Prisma.inspection_resultSelect;
type JudgedResult = Prisma.inspection_resultGetPayload<{ select: typeof RESULT_SELECT }>;

/**
 * 생산 창고 OQC 판정 취소(POP P-04-11 · 사용자 결정 2026-12-25) — 실수로 저장한 마지막 판정을 결재 없이 되돌린다.
 * 저장(`LotOqcWriteService`)이 한 일을 거꾸로 푼다: LOT 상태 · 뺀 불량과 채운 제품 · 부적합 · 불량 기록 · 의뢰.
 */
@Injectable()
export class LotOqcCancelService {
  constructor(
    private readonly idempotency: IdempotencyService,
    private readonly states: DocumentStateService,
    private readonly lots: LotQualityStatusService,
    private readonly posting: InventoryPostingService,
    private readonly issues: DocumentIssueWriteService,
  ) {}

  /** 판정이 단말 공장의 것인지는 단말 품질 쓰기 범위가 이미 봤다. */
  async cancel(inspectionResultId: bigint, context: IdempotencyContext, actor: TerminalWorkerAuditActor): Promise<LotOqcCancelView> {
    return (await this.idempotency.run(context, (tx) => this.cancelWithin(tx, inspectionResultId, actor))).body;
  }

  private async cancelWithin(tx: Tx, resultId: bigint, actor: TerminalWorkerAuditActor): Promise<LotOqcCancelView> {
    // 판정 저장 · 재고 이동 · 제품 입고와 같은 자물쇠(LOT 행)를 먼저 잡고 읽는다.
    const removal = await lockLotOqcRemovalWithin(tx, resultId);
    const result = await tx.inspection_result.findUniqueOrThrow({ where: { inspection_result_id: resultId }, select: RESULT_SELECT });
    const blocked = await lotOqcCancelBlocked(tx, resultId);
    if (blocked !== null) {
      throw new ConflictException(null, LOT_OQC_CANCEL_BLOCKED_MESSAGE[blocked.code], {
        code: blocked.code, ...(blocked.givenToLotId === null ? {} : { conflictingLotId: Number(blocked.givenToLotId) }),
      });
    }

    const at = new Date();
    const lotId = result.inspection_request.lot_id as bigint;
    const summaryBefore = await resultSummaryWithin(tx, resultId);
    await tx.inspection_result.update({
      where: { inspection_result_id: resultId },
      data: {
        status_code: this.states.assertTransition('quality.inspection_result.status_code', 'lot-oqc-cancelled', result.status_code).to,
        updated_at: at, version_no: { increment: 1 },
      },
    });
    await this.restoreRequest(tx, result, at);
    const labels = removal === null ? [] : await undoLotOqcRemovalWithin(tx, { posting: this.posting, issues: this.issues }, removal, { resultId, at, actor });
    const lotStatusCode = await this.restoreLot(tx, lotId, resultId, actor.workerId, at);
    const cancelledNonconformanceNo = await this.cancelNonconformance(tx, removal?.defect_lot_id ?? lotId, resultId, at);
    await this.reopenRetested(tx, lotId, result.confirmed_at as Date, at);
    await removeResultDefectsWithin(tx, resultId, OQC);
    await recordInspectionRequestEvent(tx, {
      inspectionRequestId: result.inspection_request_id, eventTypeCode: 'CONFIRM_CANCELLED', inspectionResultId: resultId,
      actor: { workerId: actor.workerId }, at, summaryBefore, summaryAfter: { lotStatusCode, cancelledNonconformanceNo },
    });
    await recordTerminalWorkerAudit(tx, { actor, targetTypeCode: RESULT_SOURCE, targetId: resultId, eventTypeCode: 'CANCELLED' });
    return {
      inspectionResultId: Number(resultId), lotId: Number(lotId), lotNo: result.inspection_request.lot?.lot_no as string,
      lotStatusCode, cancelledNonconformanceNo, cancelledAt: at.toISOString(),
      voidedLot: removal === null ? null : { lotId: Number(removal.defect_lot_id), lotNo: removal.defect_lot.lot_no }, labels,
    };
  }

  /**
   * 남은 판정이 있으면 완료 그대로다. 없으면 판정 저장이 세운 의뢰는 닫는다 — 아무도 요청하지 않은 검사가 대기 목록에 남지 않게 한다.
   * 저장은 의뢰를 세울 때 의뢰 시각과 확정 시각에 같은 값을 쓴다. LOT 완료 때 자동으로 선 의뢰는 다시 검사 대기다.
   */
  private async restoreRequest(tx: Tx, result: JudgedResult, at: Date): Promise<void> {
    const id = result.inspection_request_id;
    if (await tx.inspection_result.count({ where: { inspection_request_id: id, status_code: CONFIRMED } }) > 0) return;
    const { status_code: status, requested_at: requestedAt } = result.inspection_request;
    const openedByJudgment = await tx.inspection_result.count({ where: { inspection_request_id: id, confirmed_at: requestedAt } }) > 0;
    await tx.inspection_request.update({
      where: { inspection_request_id: id },
      data: {
        status_code: this.states.assertTransition(
          'quality.inspection_request.status_code', openedByJudgment ? 'lot-oqc-cancelled' : 'lot-oqc-cancelled-reopen', status,
        ).to,
        updated_at: at, version_no: { increment: 1 },
      },
    });
  }

  /** 그 판정이 남긴 첫 상태 이력의 «이전» 상태로 돌린다 — 재검은 이력이 둘(불량 → 검사 대기 → 판정)이라 첫 줄이 판정 전이다. */
  private async restoreLot(tx: Tx, lotId: bigint, resultId: bigint, workerId: bigint, at: Date): Promise<string> {
    const first = await tx.lot_status_event.findFirstOrThrow({
      where: { lot_id: lotId, source_document_type_code: RESULT_SOURCE, source_document_id: resultId },
      orderBy: { lot_status_event_id: 'asc' }, select: { previous_status_code: true },
    });
    const before = first.previous_status_code ?? '';
    const { movedLotIds } = await this.lots.moveWithin(tx, [lotId], RESTORE_ACTION[before], {
      changedWorkerId: workerId, changedAt: at, sourceDocumentTypeCode: RESULT_SOURCE, sourceDocumentId: resultId, reason: 'OQC 판정 취소',
    });
    if (movedLotIds.length === 0) throw new ConflictException(null, LOT_OQC_CANCEL_BLOCKED_MESSAGE.LOT_STATUS_CHANGED, { code: 'LOT_STATUS_CHANGED' });
    return before;
  }

  /** 불합격이나 불량 빼기가 세운 부적합을 닫는다. 그 LOT 에 열린 부적합이 이미 있어 새로 세우지 않았으면 null. */
  private async cancelNonconformance(tx: Tx, lotId: bigint, resultId: bigint, at: Date): Promise<string | null> {
    const made = await tx.nonconformance.findFirst({
      where: { inspection_result_id: resultId, nonconformance_lot: { some: { lot_id: lotId } } },
      select: { nonconformance_id: true, nonconformance_no: true, status_code: true },
    });
    if (made === null) return null;
    await tx.nonconformance.update({
      where: { nonconformance_id: made.nonconformance_id },
      data: {
        status_code: this.states.assertTransition('quality.nonconformance.status_code', 'lot-oqc-cancelled', made.status_code).to,
        closed_at: at, updated_at: at, version_no: { increment: 1 },
      },
    });
    return made.nonconformance_no;
  }

  /** 재작업 창고 재검(`closeForRetestWithin`)이 이 판정과 같은 시각에 종결한 이전 부적합을 처분 대기로 다시 연다. */
  private async reopenRetested(tx: Tx, lotId: bigint, confirmedAt: Date, at: Date): Promise<void> {
    const closed = await tx.nonconformance.findFirst({
      where: { closed_at: confirmedAt, action_description: RETEST_ACTION, nonconformance_lot: { some: { lot_id: lotId } } },
      select: { nonconformance_id: true, status_code: true },
    });
    if (closed === null) return;
    await tx.nonconformance.update({
      where: { nonconformance_id: closed.nonconformance_id },
      data: {
        status_code: this.states.assertTransition('quality.nonconformance.status_code', 'lot-oqc-retest-cancelled', closed.status_code).to,
        closed_at: null, action_description: null, action_completed_at: null, updated_at: at, version_no: { increment: 1 },
      },
    });
  }
}
