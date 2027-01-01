import { Prisma } from '@prisma/client';

import { ISSUED_OUT } from '../../core/material-issue/issued-out';
import { transferCoverage } from '../../core/material-issue/planned-stock';
import { needItemOf } from './whole-lot/need';

const ZERO = new Prisma.Decimal(0);
const REQUEST = 'MATERIAL_ISSUE_REQUEST';

type OrderRow = { picking_order_id: bigint; source_document_type_code: string; source_document_id: bigint };

/**
 * 지시서마다 「피킹을 마친 품목 수」(omf-mes-client#2758 · 사용자 결정 2026-12-25)와 「출고를 마친 품목 수」(client#3463 ·
 * 사용자 결정 2027-01-01). 이 지시서가 맡은 양을 다 집은 · 다 내보낸 품목만 센다 —
 * 맡은 양은 상세의 품목 요약과 같은 식이다(요청 수량 − 같은 요청의 다른 지시서가 집은 양 − 받은 넘김).
 * ⚠ 재고가 없어 더 못 집는 품목은 세지 않는다 — 그 품목까지 「다 집음」으로 보는 상세의 `fullyPicked`(출고 완료 판정)와 다르다.
 * 지시서 수와 상관없이 질의 수가 같다 — 목록 한 쪽을 한 번에 읽는다.
 */
export async function pickedItemCounts(db: Prisma.TransactionClient, rows: readonly OrderRow[]): Promise<Map<bigint, { picked: number; issued: number }>> {
  const requestIds = [...new Set(rows.filter((row) => row.source_document_type_code === REQUEST).map((row) => row.source_document_id))];
  if (requestIds.length === 0) return new Map();
  const [requests, picked, issuedLines] = await Promise.all([
    db.material_issue_request.findMany({
      where: { material_issue_request_id: { in: requestIds } },
      select: {
        material_issue_request_id: true, work_order_id: true,
        material_issue_request_line: { select: { material_issue_request_line_id: true, item_id: true, requested_qty: true } },
      },
    }),
    db.picking_line.findMany({
      where: { picked_qty: { gt: 0 }, picking_order: { source_document_type_code: REQUEST, source_document_id: { in: requestIds } } },
      select: {
        picking_line_id: true, picking_order_id: true, item_id: true, picked_qty: true, material_issue_request_line_id: true,
        picking_order: { select: { status_code: true } },
      },
    }),
    db.goods_issue_line.groupBy({
      by: ['picking_line_id'],
      where: { ...ISSUED_OUT, picking_line: { picking_order_id: { in: rows.map((row) => row.picking_order_id) } } },
      _sum: { issue_qty: true },
    }),
  ]);
  const covered = await transferCoverage(db, requests.flatMap((request) => (request.work_order_id === null ? [] : [request.work_order_id])));
  const linesOf = new Map(requests.map((request) => [request.material_issue_request_id, request.material_issue_request_line]));
  const issuedOf = new Map(issuedLines.map((line) => [line.picking_line_id, line._sum.issue_qty ?? ZERO]));

  const counts = new Map<bigint, { picked: number; issued: number }>();
  for (const row of rows) {
    const lines = row.source_document_type_code === REQUEST ? (linesOf.get(row.source_document_id) ?? []) : [];
    const needItem = needItemOf(lines);
    const share = new Map<bigint, Prisma.Decimal>();
    const mine = new Map<bigint, Prisma.Decimal>();
    const issued = new Map<bigint, Prisma.Decimal>();
    for (const line of lines) {
      const elsewhere = picked
        .filter((pick) => pick.material_issue_request_line_id === line.material_issue_request_line_id
          && pick.picking_order_id !== row.picking_order_id && pick.picking_order.status_code !== 'CANCELLED')
        .reduce((sum, pick) => sum.plus(pick.picked_qty), covered.get(line.material_issue_request_line_id) ?? ZERO);
      share.set(line.item_id, (share.get(line.item_id) ?? ZERO).plus(Prisma.Decimal.max(line.requested_qty.minus(elsewhere), ZERO)));
    }
    for (const pick of picked.filter((line) => line.picking_order_id === row.picking_order_id)) {
      const itemId = needItem(pick);
      mine.set(itemId, (mine.get(itemId) ?? ZERO).plus(pick.picked_qty));
      issued.set(itemId, (issued.get(itemId) ?? ZERO).plus(issuedOf.get(pick.picking_line_id) ?? ZERO));
    }
    const done = (qtyOf: Map<bigint, Prisma.Decimal>) => [...share].filter(([itemId, qty]) => (qtyOf.get(itemId) ?? ZERO).gte(qty)).length;
    counts.set(row.picking_order_id, { picked: done(mine), issued: done(issued) });
  }
  return counts;
}
