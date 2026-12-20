import { Prisma } from '@prisma/client';

/** 통째 지시서 완료 기록(피처 021 R-8 · FR-017) — 방식·시각·한 사람(계정 또는 단말 작업자)·단말·출고 번호. */
export interface CompletionView {
  modeCode: string;
  completedAt: string;
  completedByName: string | null;
  workerName: string | null;
  terminalCode: string | null;
  goodsIssueNo: string | null;
}

interface CompletedRow {
  picking_order_id: bigint;
  completion_mode_code: string | null;
  completed_at: Date | null;
  completed_by: bigint | null;
  completed_worker_id: bigint | null;
  completed_terminal_id: bigint | null;
}

export async function completionOf(db: Prisma.TransactionClient, order: CompletedRow): Promise<CompletionView | null> {
  if (order.completion_mode_code === null || order.completed_at === null) return null;
  const [user, worker, terminal, issue] = await Promise.all([
    order.completed_by === null ? null : db.app_user.findUnique({ where: { app_user_id: order.completed_by }, select: { user_name: true } }),
    order.completed_worker_id === null ? null : db.worker.findUnique({ where: { worker_id: order.completed_worker_id }, select: { worker_name: true } }),
    order.completed_terminal_id === null ? null : db.terminal.findUnique({ where: { terminal_id: order.completed_terminal_id }, select: { terminal_code: true } }),
    db.goods_issue.findFirst({
      where: { source_document_type_code: 'PICKING_ORDER', source_document_id: order.picking_order_id, status_code: { in: ['POSTED', 'CANCEL_REQUESTED'] } },
      orderBy: { goods_issue_id: 'desc' }, select: { goods_issue_no: true },
    }),
  ]);
  return {
    modeCode: order.completion_mode_code,
    completedAt: order.completed_at.toISOString(),
    completedByName: user?.user_name ?? worker?.worker_name ?? null,
    workerName: worker?.worker_name ?? null,
    terminalCode: terminal?.terminal_code ?? null,
    goodsIssueNo: issue?.goods_issue_no ?? null,
  };
}
