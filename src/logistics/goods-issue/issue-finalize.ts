import { Prisma } from '@prisma/client';

import { assertUpdated } from '../../common/optimistic-lock';
import { DocumentStateService } from '../../core/document-state';
import { InventoryPostingService } from '../../core/inventory-posting';
import { releaseAllocationForReturn } from '../inbound-lot/inbound-lot-return';
import { followUpIssue } from './issue-followup';
import { isInTransitIssue } from './issue-in-transit';
import { assertNotOnCart, assertPickingRemainder } from './issue-picking-remainder';
import { postIssue } from './issue-posting';
import type { PostIssueInput } from './issue-posting';

type FinalizeContext =
  | { kind: 'WHOLE_LOT'; appUserId: number | undefined }
  | { kind: 'CART'; appUserId: number | undefined }
  | { kind: 'NEW'; appUserId: number | undefined }
  | { kind: 'REGISTERED'; version: number; appUserId: number | undefined; workerId?: bigint };

/**
 * 일반·통째 출고 확정 순서의 정본. 호출자가 승인·상태·버전 검사와 tx를 소유한다.
 * 신규 전표는 버전 1 유지, 등록 전표는 잠근 버전으로 갱신한다.
 * WHOLE_LOT은 잠긴 통째 지시서로부터 호출하며 LOT 분할 없이 품질별 피킹 행을 출고한다.
 * CART 는 대차에 실은 LOT 을 그대로 낸다 — 대차마다 이미 나눴다.
 * POSTED 저장 후 원천을 갱신해야 이번 출고가 누적량에 포함된다.
 */
export async function finalizeIssue(
  tx: Prisma.TransactionClient,
  posting: InventoryPostingService,
  documentState: DocumentStateService,
  input: Omit<PostIssueInput, 'splitPartial' | 'splitPickedRows' | 'splitWholeRows' | 'inTransit'>,
  context: FinalizeContext,
): Promise<void> {
  const { header, lines } = input;
  await assertPickingRemainder(tx, header.sourceDocumentTypeCode, header.sourceDocumentId, lines);
  if (context.kind !== 'CART') await assertNotOnCart(tx, header.sourceDocumentTypeCode, lines);
  const inTransit = await isInTransitIssue(tx, header);
  await postIssue(tx, posting, {
    ...input,
    inTransit,
    splitPartial: context.kind !== 'WHOLE_LOT' && context.kind !== 'CART' && header.sourceDocumentTypeCode === 'PICKING_ORDER',
    ...(context.kind === 'WHOLE_LOT' ? { splitPickedRows: true } : {}),
    ...(header.sourceDocumentTypeCode === 'PICKING_ORDER' ? {} : { splitWholeRows: true }),
  }, context.appUserId);

  if (input.documents !== undefined) {
    await tx.goods_issue.updateMany({
      where: { goods_issue_id: { in: input.documents.map((document) => document.goodsIssueId) } },
      data: { status_code: 'POSTED', in_transit: inTransit },
    });
  } else if (context.kind !== 'REGISTERED') {
    await tx.goods_issue.update({
      where: { goods_issue_id: header.goodsIssueId },
      data: { status_code: 'POSTED', in_transit: inTransit },
    });
  } else {
    const by = context.appUserId === undefined ? null : BigInt(context.appUserId);
    const moved = await tx.goods_issue.updateMany({
      where: { goods_issue_id: header.goodsIssueId, version_no: context.version },
      data: {
        status_code: 'POSTED', in_transit: inTransit, version_no: { increment: 1 }, updated_by: by,
        posted_at: new Date(), posted_by: by, posted_worker_id: context.workerId ?? null,
      },
    });
    assertUpdated(moved.count);
  }
  await followUpIssue(tx, documentState, {
    sourceDocumentTypeCode: header.sourceDocumentTypeCode,
    sourceDocumentId: header.sourceDocumentId,
    lines,
    appUserId: context.appUserId,
  });
  if (header.issueTypeCode === 'SUPPLIER_RETURN' && header.sourceDocumentTypeCode === 'DISPOSITION_DECISION') {
    await releaseAllocationForReturn(tx, {
      goodsIssueId: header.goodsIssueId, lotIds: lines.map((line) => BigInt(line.lotId)), appUserId: context.appUserId, at: input.occurredAt,
    });
  }
}
