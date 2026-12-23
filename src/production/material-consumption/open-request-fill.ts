import { Prisma } from '@prisma/client';

import { regrindOf } from '../../core/bom/regrind';
import { DocumentStateService } from '../../core/document-state';
import { ACTIVE_REQUEST_STATUSES, openQty, transferCoverage } from '../../core/material-issue/planned-stock';
import { cancelUnpickedPickings } from '../../core/material-issue/request-lifecycle';

/**
 * PDA 출고 없이 투입한 생산 창고 봉지가 채우는 원래 출고 요청(사용자 결정 2026-12-23) — 요청이 그대로 남으면 창고가 같은 자재를 또 내보낸다.
 * 남은 양은 PDA 와 같다: 요청 − 집은 양 − 받은 이관 · 이관 예정. 이미 집은 봉지는 건드리지 않는다.
 */
type Tx = Prisma.TransactionClient;
const ZERO = new Prisma.Decimal(0);

export interface OpenRequestLine { requestId: bigint; requestLineId: bigint; itemId: bigint; uomId: bigint; openQty: Prisma.Decimal }

const openRequests = (workOrderId: bigint) => ({
  work_order_id: workOrderId, request_type_code: 'WORK_ORDER', whole_lot: true, status_code: { in: ACTIVE_REQUEST_STATUSES }, closed_at: null, cancelled_at: null,
});

/** 그 봉지가 채울 요청 줄 — 자기 품목의 줄, 없으면 재생재가 대신하는 신재의 줄(PDA 집기와 같다). 없으면 `null`. */
export async function openRequestLineFor(tx: Tx, workOrderId: bigint, bag: { item_id: bigint; uom_id: bigint }): Promise<OpenRequestLine | null> {
  const lines = (await openLines(tx, workOrderId)).filter((line) => line.uomId === bag.uom_id);
  const own = lines.filter((line) => line.itemId === bag.item_id);
  if (own.length > 0) return own.find((line) => line.openQty.greaterThan(0)) ?? null;
  const virgin = (await regrindOf(tx, lines.map((line) => line.itemId))).get(bag.item_id);
  return lines.find((line) => line.itemId === virgin && line.openQty.greaterThan(0)) ?? null;
}

async function openLines(tx: Tx, workOrderId: bigint): Promise<OpenRequestLine[]> {
  const [lines, covered] = await Promise.all([
    tx.material_issue_request_line.findMany({
      where: { material_issue_request: openRequests(workOrderId) }, orderBy: { material_issue_request_line_id: 'asc' },
      select: {
        material_issue_request_id: true, material_issue_request_line_id: true, item_id: true, uom_id: true, requested_qty: true,
        picking_line: { where: { picking_order: { status_code: { not: 'CANCELLED' } } }, select: { picked_qty: true } },
      },
    }),
    transferCoverage(tx, [workOrderId]),
  ]);
  return lines.map((line) => ({
    requestId: line.material_issue_request_id, requestLineId: line.material_issue_request_line_id, itemId: line.item_id, uomId: line.uom_id,
    openQty: openQty(line.requested_qty, line.picking_line.reduce((sum, pick) => sum.plus(pick.picked_qty), ZERO))
      .minus(covered.get(line.material_issue_request_line_id) ?? ZERO),
  }));
}

/** 봉지보다 먼저 잠근다 — PDA 집기 · 출고 완료와 같은 차례(지시서 → 요청 → LOT)라 남은 양을 두 번 채우지 않는다. */
export async function lockOpenRequests(tx: Tx, workOrderId: bigint): Promise<void> {
  const ids = (await tx.material_issue_request.findMany({ where: openRequests(workOrderId), select: { material_issue_request_id: true } }))
    .map((row) => row.material_issue_request_id);
  if (ids.length === 0) return;
  await tx.$queryRaw`
    SELECT picking_order_id FROM logistics.picking_order
     WHERE source_document_type_code = 'MATERIAL_ISSUE_REQUEST' AND source_document_id = ANY(${ids}::bigint[]) AND status_code = 'REGISTERED'
     ORDER BY picking_order_id FOR UPDATE`;
  await tx.$queryRaw`
    SELECT material_issue_request_id FROM logistics.material_issue_request WHERE material_issue_request_id = ANY(${ids}::bigint[])
     ORDER BY material_issue_request_id FOR UPDATE`;
}

/** 요청이 다 채워졌으면 아무것도 집지 않은 열린 지시서를 취소한다 — 남겨 두면 PDA 가 집을 것 없는 지시서를 띄운다. */
export async function cancelFilledPickings(
  tx: Tx, documentState: DocumentStateService, workOrderId: bigint, requestId: bigint, appUserId: number | undefined,
): Promise<void> {
  const left = (await openLines(tx, workOrderId)).some((line) => line.requestId === requestId && line.openQty.greaterThan(0));
  if (!left) await cancelUnpickedPickings(tx, documentState, requestId, appUserId ?? null);
}
