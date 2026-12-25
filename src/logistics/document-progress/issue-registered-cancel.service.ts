import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';

import { ContractException, ERROR_CODE } from '../../common/errors';
import { ApprovalService } from '../../core/approval';
import { DocumentStateService } from '../../core/document-state';
import { PrismaService } from '../../prisma/prisma.service';
import { goodsIssueSummaries } from '../goods-issue/goods-issue-summary';
import { GoodsIssueView, goodsIssueView } from '../goods-issue/goods-issue-view';
import { APPROVAL_TYPE } from '../goods-issue/goods-issue.service';
import { lockIssueDocumentLifecycle } from '../goods-issue/issue-lifecycle-lock';
import { DocumentCancelService } from './document-cancel.service';
import { DOCUMENT_SCHEMA, DOCUMENT_TYPES } from './document-type-registry';

const TYPE = 'GOODS_ISSUE';
const CANCEL_REGISTERED = 'goods-issue-cancel-registered';

const blocked = (code: string, message: string): ContractException =>
  new ContractException(HttpStatus.CONFLICT, [{ scope: 'screen', code, message }]);

/**
 * 확정 전 공급사 반품을 결재 없이 취소한다(사용자 결정 2026-12-25). 등록만 한 반품은 재고가 빠진 적이 없어 되돌릴 원장도,
 * 줄였던 P/O 배정도 없다 — 상태만 옮기고 취소 흔적을 남긴다. 확정한 출고는 이 길이 아니라 취소 결재로 간다.
 */
@Injectable()
export class IssueRegisteredCancelService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly requests: DocumentCancelService,
    private readonly approvals: ApprovalService,
    private readonly documentState: DocumentStateService,
  ) {}

  async cancel(goodsIssueId: bigint, version: number, reason: string, appUserId: number): Promise<GoodsIssueView> {
    const cancelledAt = new Date();
    const mapping = DOCUMENT_TYPES[TYPE];

    return this.prisma.$transaction(async (tx) => {
      await lockIssueDocumentLifecycle(tx, goodsIssueId);
      const locked = await this.requests.lockDocument(tx, TYPE, goodsIssueId);
      if (locked === undefined) throw new NotFoundException('없는 출고입니다.');
      const issue = await tx.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: goodsIssueId }, select: { issue_type_code: true } });
      // 기타출고는 승인 흐름이 있다 — 승인자가 본 전표를 결재 없이 없애지 않는다.
      if (issue.issue_type_code !== 'SUPPLIER_RETURN') {
        throw new ContractException(HttpStatus.BAD_REQUEST, [
          { scope: 'screen', code: ERROR_CODE.TYPE_NOT_CANCELABLE, message: '확정 전 취소는 공급사 반품만 할 수 있습니다.' },
        ]);
      }
      if (locked.status_code === 'CANCELLED') throw blocked(ERROR_CODE.ALREADY_CANCELLED, '이미 취소된 출고입니다.');
      if (locked.status_code === 'CANCEL_REQUESTED') throw blocked(ERROR_CODE.CANCEL_IN_PROGRESS, '취소 결재가 진행 중인 출고입니다.');
      if (locked.status_code !== 'REGISTERED') throw blocked(ERROR_CODE.STATE_LOCKED, '이미 확정한 반품입니다. 취소 결재를 요청하세요.');
      const transition = this.documentState.assertTransition(`${DOCUMENT_SCHEMA}.${mapping.delegate}.status_code`, CANCEL_REGISTERED, locked.status_code);
      // 올려 둔 승인 요청이 결재함에 떠 있는 채로 전표만 사라지지 않게 한다.
      await this.approvals.assertNoOpenRequest(tx, TYPE, goodsIssueId, APPROVAL_TYPE);

      await tx.document_cancellation.create({
        data: {
          document_type_code: TYPE, document_id: goodsIssueId, previous_status_code: locked.status_code,
          reason_detail: reason, cancelled_at: cancelledAt, cancelled_by: BigInt(appUserId),
        },
      });
      await this.requests.applyStatus(tx, mapping, goodsIssueId, version, transition.to);

      const row = await tx.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: goodsIssueId } });
      return goodsIssueView(row, (await goodsIssueSummaries(tx, [row]))(row));
    });
  }
}
