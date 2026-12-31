import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';

import { recordTerminalWorkerAudit, TerminalWorkerAuditActor } from '../../audit/terminal-worker-audit';
import { ContractException, ERROR_CODE } from '../../common/errors';
import { DocumentStateService } from '../../core/document-state';
import { PrismaService } from '../../prisma/prisma.service';
import { lockCancelledIssuePicking, restoreCancelledIssue } from '../goods-issue/issue-cancel-restore';
import { lockIssueDocumentLifecycle } from '../goods-issue/issue-lifecycle-lock';
import { CancelEligibilityService, IN_TRANSIT_RESOLVED_MESSAGE, RECEIVED_MESSAGE } from './cancel-eligibility.service';
import { DocumentCancelExecuteService } from './document-cancel-execute.service';
import { DocumentCancelService } from './document-cancel.service';
import { DOCUMENT_SCHEMA, DOCUMENT_TYPES } from './document-type-registry';
import { MATERIAL_USE_CODE, MATERIAL_USE_MESSAGES } from './issue-material-use';

/** 계약 `GoodsIssueCancelResult`. */
export interface GoodsIssueCancelResult {
  goodsIssueId: number;
  goodsIssueNo: string;
  statusCode: string;
  cancelledAt: string;
  pickingOrderId: number;
  pickingOrderStatusCode: string;
  repickable: boolean;
}

const TYPE = 'GOODS_ISSUE';
const DIRECT_CANCEL = 'goods-issue-direct-cancel';
const PICKING_ORDER = 'PICKING_ORDER';

const blocked = (code: string, message: string): ContractException =>
  new ContractException(HttpStatus.CONFLICT, [{ scope: 'screen', code, message }]);

/**
 * PDA · 창고 POP 이 잘못 확정한 자재 피킹 출고를 결재 없이 취소한다(사용자 결정 2026-12-25). 결재를 뺀 나머지 — 잠금 순서 · 판정 ·
 * 역전기 · 요청과 피킹 복원 — 는 물류 문서 취소 실행과 같은 함수를 쓴다. 취소한 사람은 계정이 아니라 작업자 · 단말이다.
 */
@Injectable()
export class IssueDirectCancelService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly requests: DocumentCancelService,
    private readonly executes: DocumentCancelExecuteService,
    private readonly documentState: DocumentStateService,
    private readonly eligibility: CancelEligibilityService,
  ) {}

  async cancel(goodsIssueId: bigint, reason: string, actor: TerminalWorkerAuditActor): Promise<GoodsIssueCancelResult> {
    const cancelledAt = new Date();
    const mapping = DOCUMENT_TYPES[TYPE];

    return this.prisma.$transaction(async (tx) => {
      await lockIssueDocumentLifecycle(tx, goodsIssueId);
      const locked = await this.requests.lockDocument(tx, TYPE, goodsIssueId);
      if (locked === undefined) throw new NotFoundException('없는 출고입니다.');
      const issue = await tx.goods_issue.findUniqueOrThrow({
        where: { goods_issue_id: goodsIssueId },
        select: { goods_issue_no: true, source_document_type_code: true, source_document_id: true },
      });
      if (issue.source_document_type_code !== PICKING_ORDER) {
        throw new ContractException(HttpStatus.BAD_REQUEST, [
          { scope: 'screen', code: ERROR_CODE.TYPE_NOT_CANCELABLE, message: '자재 피킹 출고만 여기서 취소할 수 있습니다.' },
        ]);
      }
      if (locked.status_code === 'CANCELLED') throw blocked(ERROR_CODE.ALREADY_CANCELLED, '이미 취소된 출고입니다.');
      if (locked.status_code === 'CANCEL_REQUESTED') {
        throw blocked(ERROR_CODE.CANCEL_IN_PROGRESS, '관리웹에서 취소 결재가 진행 중인 출고입니다.');
      }
      if (locked.status_code !== 'POSTED') throw blocked(ERROR_CODE.STATE_LOCKED, '아직 확정되지 않은 출고입니다.');
      const transition = this.documentState.assertTransition(`${DOCUMENT_SCHEMA}.${mapping.delegate}.status_code`, DIRECT_CANCEL, locked.status_code);

      // 판정보다 먼저 W/O 를 잠근다 — 판정과 역전기 사이에 투입 · 반납 · 이관 · 최종 마감이 끼어들지 못한다.
      await lockCancelledIssuePicking(tx, goodsIssueId);
      const verdict = await this.eligibility.evaluate(tx, TYPE, goodsIssueId);
      if (verdict.cancelApprovalRequestId !== undefined) {
        throw blocked(ERROR_CODE.CANCEL_IN_PROGRESS, '관리웹에서 취소 결재가 진행 중인 출고입니다.');
      }
      if (verdict.hasLocationlessReceipt) throw blocked(ERROR_CODE.STATE_LOCKED, '현장에서 수령한 작업지시 출고는 취소할 수 없습니다.');
      if (verdict.received) throw blocked(ERROR_CODE.STATE_LOCKED, RECEIVED_MESSAGE);
      if (verdict.inTransitResolved) throw blocked(ERROR_CODE.STATE_LOCKED, IN_TRANSIT_RESOLVED_MESSAGE);
      if (verdict.materialUse !== undefined) throw blocked(MATERIAL_USE_CODE[verdict.materialUse], MATERIAL_USE_MESSAGES[verdict.materialUse]);
      // 위에서 문구를 가르지 못한 사유(후속 문서 등)도 통과시키지 않는다 — 판정 함수가 막으면 막는다.
      if (!verdict.cancellable) throw blocked(verdict.cancelBlockedReasonCode ?? ERROR_CODE.STATE_LOCKED, '지금은 취소할 수 없는 출고입니다.');

      await tx.document_cancellation.create({
        data: {
          document_type_code: TYPE,
          document_id: goodsIssueId,
          previous_status_code: locked.status_code,
          reason_detail: reason,
          cancelled_at: cancelledAt,
          cancelled_worker_id: actor.workerId,
          cancelled_terminal_id: actor.terminalId,
        },
      });
      // 상태 전이 «앞»이다 — 역처리가 400 `NEGATIVE_BALANCE` 면 상태도 안 옮긴다(취소 실행과 같은 순서).
      await this.executes.reverseLedger(tx, TYPE, goodsIssueId, cancelledAt, undefined);
      await this.requests.applyStatus(tx, mapping, goodsIssueId, locked.version_no, transition.to);
      await restoreCancelledIssue(tx, goodsIssueId, undefined);
      await recordTerminalWorkerAudit(tx, { actor, targetTypeCode: TYPE, targetId: goodsIssueId, eventTypeCode: 'CANCEL' });

      const order = await tx.picking_order.findUniqueOrThrow({
        where: { picking_order_id: issue.source_document_id },
        select: { status_code: true },
      });
      return {
        goodsIssueId: Number(goodsIssueId),
        goodsIssueNo: issue.goods_issue_no,
        statusCode: transition.to,
        cancelledAt: cancelledAt.toISOString(),
        pickingOrderId: Number(issue.source_document_id),
        pickingOrderStatusCode: order.status_code,
        repickable: order.status_code === 'REGISTERED',
      };
    });
  }
}
