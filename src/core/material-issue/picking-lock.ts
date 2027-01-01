import { Prisma } from '@prisma/client';

import { ACTIVE_REQUEST_STATUSES } from './planned-stock';

type Tx = Prisma.TransactionClient;

/** 같은 지시서의 피킹끼리 직렬화한다 — 분할 라인의 line_no 배정. 출고 취소의 피킹 복원도 라인을 넣으므로 함께 잡는다. */
export async function lockMaterialPick(tx: Tx, pickingOrderId: number | bigint): Promise<void> {
  await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext('material-pick'), hashtext(${String(pickingOrderId)}))`;
}

/**
 * 출고 요청들의 열린 피킹 지시를 잠근다 — 요청·LOT·잔액보다 «먼저» 부른다. 집기와 출고 확정이 지시서 → LOT → 잔액 → 요청 순서로 잠그므로
 * 거꾸로 잡으면 서로 기다린다. 잠그지 않고 읽으면 커밋 전인 집기를 못 본 채 지시서를 닫아 재고에 집힘이 남는다.
 */
export async function lockOpenPickings(tx: Tx, requestIds: readonly bigint[]): Promise<void> {
  if (requestIds.length === 0) return;
  const orders = await tx.picking_order.findMany({
    where: { source_document_type_code: 'MATERIAL_ISSUE_REQUEST', source_document_id: { in: [...requestIds] }, status_code: 'REGISTERED' },
    select: { picking_order_id: true }, orderBy: { picking_order_id: 'asc' },
  });
  if (orders.length === 0) return;
  // 일반 피킹은 헤더를 잠그지 않는다 — 피킹끼리의 잠금을 함께 잡아야 줄을 선다.
  for (const order of orders) await lockMaterialPick(tx, order.picking_order_id);
  await tx.$queryRaw`
    SELECT picking_order_id FROM logistics.picking_order WHERE picking_order_id = ANY(${orders.map((order) => order.picking_order_id)}::bigint[])
     ORDER BY picking_order_id FOR UPDATE`;
}

/** 그 W/O 의 열린 출고 요청을 잠근다 — PDA 집기 · 출고 완료와 같은 차례(지시서 → 요청 → LOT)라 LOT 보다 먼저 부른다. */
export async function lockOpenRequests(tx: Tx, workOrderId: bigint): Promise<void> {
  const requests = await tx.material_issue_request.findMany({
    where: {
      work_order_id: workOrderId, request_type_code: 'WORK_ORDER', whole_lot: true, status_code: { in: ACTIVE_REQUEST_STATUSES }, closed_at: null, cancelled_at: null,
    },
    select: { material_issue_request_id: true },
  });
  if (requests.length === 0) return;
  const ids = requests.map((row) => row.material_issue_request_id);
  await lockOpenPickings(tx, ids);
  await tx.$queryRaw`
    SELECT material_issue_request_id FROM logistics.material_issue_request WHERE material_issue_request_id = ANY(${ids}::bigint[])
     ORDER BY material_issue_request_id FOR UPDATE`;
}
