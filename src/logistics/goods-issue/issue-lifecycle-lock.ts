import { Prisma } from '@prisma/client';

/** 출고 확정/취소의 교차 잠금: 헤더·라인·LOT 잠금 전에 같은 지시서 단위로 직렬화한다. */
export async function lockIssueLifecycle(tx: Prisma.TransactionClient, sourceType: string, sourceId: bigint): Promise<void> {
  if (sourceType !== 'PICKING_ORDER') return;
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext('picking-issue-lifecycle'), hashtext(${String(sourceId)}))::text`;
}

export async function lockIssueDocumentLifecycle(tx: Prisma.TransactionClient, issueId: bigint): Promise<void> {
  const issue = await tx.goods_issue.findUnique({ where: { goods_issue_id: issueId }, select: { source_document_type_code: true, source_document_id: true } });
  if (issue) await lockIssueLifecycle(tx, issue.source_document_type_code, issue.source_document_id);
}
