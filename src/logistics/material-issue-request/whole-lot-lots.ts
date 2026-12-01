import { Prisma } from '@prisma/client';

import { CompletionView, completionOf } from '../picking/whole-lot/completion-record';

/** W-02-11 상세의 통째 요청 LOT 줄(피처 021 FR-021) — 줄 아래 LOT · 수량 · 위치 · 추천 외 · 출고됨. */
export interface WholeLotRow {
  lotNo: string;
  locationCode: string;
  qty: number;
  recommended: boolean;
  issued: boolean;
}

interface Row {
  material_issue_request_line_id: bigint; lot_no: string; location_code: string; planned_qty: Prisma.Decimal; picked_qty: Prisma.Decimal;
  recommended: boolean; issued_qty: Prisma.Decimal; order_picked: boolean;
}

/**
 * 취소 안 된 지시서의 피킹 줄 — 나갔으면 출고 수량, 집었으면 집은 수량, 피킹 0건 지시서면 추천 줄 계획 수량(출고 예정과 같은 규칙).
 * 완료 기록은 요청의 가장 최근 완료 지시서.
 */
export async function wholeLotDetail(
  db: Prisma.TransactionClient,
  requestId: bigint,
): Promise<{ lots: Map<bigint, WholeLotRow[]>; completion: CompletionView | null }> {
  const rows = await db.$queryRaw<Row[]>`
    SELECT pl.material_issue_request_line_id, l.lot_no, loc.location_code, pl.planned_qty, pl.picked_qty, pl.recommended,
           COALESCE((SELECT sum(gil.issue_qty) FROM logistics.goods_issue_line gil JOIN logistics.goods_issue gi ON gi.goods_issue_id = gil.goods_issue_id
                      WHERE gil.picking_line_id = pl.picking_line_id AND gi.status_code = 'POSTED'), 0) AS issued_qty,
           EXISTS (SELECT 1 FROM logistics.picking_line o WHERE o.picking_order_id = pl.picking_order_id AND o.picked_qty > 0) AS order_picked
      FROM logistics.picking_line pl
      JOIN logistics.picking_order po ON po.picking_order_id = pl.picking_order_id
      JOIN trace.lot l ON l.lot_id = pl.lot_id
      JOIN mdm.location loc ON loc.location_id = pl.location_id
     WHERE po.source_document_type_code = 'MATERIAL_ISSUE_REQUEST' AND po.source_document_id = ${requestId} AND po.status_code <> 'CANCELLED'
     ORDER BY pl.picking_order_id, pl.line_no`;
  const lots = new Map<bigint, WholeLotRow[]>();
  for (const row of rows) {
    const issued = new Prisma.Decimal(row.issued_qty);
    const qty = issued.gt(0) ? issued : row.order_picked ? new Prisma.Decimal(row.picked_qty) : row.recommended ? new Prisma.Decimal(row.planned_qty) : null;
    if (qty === null || qty.lte(0)) continue;
    const list = lots.get(row.material_issue_request_line_id) ?? [];
    list.push({ lotNo: row.lot_no, locationCode: row.location_code, qty: qty.toNumber(), recommended: row.recommended, issued: issued.gt(0) });
    lots.set(row.material_issue_request_line_id, list);
  }
  const completed = await db.picking_order.findFirst({
    where: { source_document_type_code: 'MATERIAL_ISSUE_REQUEST', source_document_id: requestId, completion_mode_code: { not: null } },
    orderBy: { completed_at: 'desc' },
  });
  return { lots, completion: completed === null ? null : await completionOf(db, completed) };
}
