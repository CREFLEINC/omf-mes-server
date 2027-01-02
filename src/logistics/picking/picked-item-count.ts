import { Prisma } from '@prisma/client';

import { ISSUED_OUT } from '../../core/material-issue/issued-out';
import { transferCoverage } from '../../core/material-issue/planned-stock';
import { issuesRemaining } from '../shopfloor-receipt/issue-remaining';
import { needItemOf } from './whole-lot/need';

const ZERO = new Prisma.Decimal(0);
const REQUEST = 'MATERIAL_ISSUE_REQUEST';

type OrderRow = { picking_order_id: bigint; source_document_type_code: string; source_document_id: bigint; warehouse_id: bigint };

/** 지시서 하나에서 피킹 · 출고 · 입고를 마친 품목 수와, 일부라도 보낸 품목 수(`sent`) · 그중 보낸 만큼 다 받은 품목 수(`sentReceived`). */
export interface DoneItemCounts { picked: number; issued: number; received: number; sent: number; sentReceived: number }

/**
 * 지시서마다 「피킹을 마친 품목 수」(omf-mes-client#2758 · 사용자 결정 2026-12-25)와 「출고를 마친 품목 수」(client#3463 ·
 * 사용자 결정 2027-01-01). 이 지시서가 맡은 양을 다 집은 · 다 내보낸 품목만 센다 —
 * 맡은 양은 상세의 품목 요약과 같은 식이다(요청 수량 − 같은 요청의 다른 지시서가 집은 양 − 받은 넘김).
 * ⚠ 재고가 없어 더 못 집는 품목은 세지 않는다 — 그 품목까지 「다 집음」으로 보는 상세의 `fullyPicked`(출고 완료 판정)와 다르다.
 * 「입고를 마친 품목 수」(사용자 승인 2027-01-02)는 출고를 마친 품목 가운데 이 지시서의 출고 줄에 더 받을 양이 없는 것이다 — 같은 창고 안의 출고는 0.
 * 지시서 수와 상관없이 질의 수가 같다 — 목록 한 쪽을 한 번에 읽는다.
 */
export async function pickedItemCounts(db: Prisma.TransactionClient, rows: readonly OrderRow[]): Promise<Map<bigint, DoneItemCounts>> {
  const requestIds = [...new Set(rows.filter((row) => row.source_document_type_code === REQUEST).map((row) => row.source_document_id))];
  if (requestIds.length === 0) return new Map();
  const [requests, picked, issuedLines] = await Promise.all([
    db.material_issue_request.findMany({
      where: { material_issue_request_id: { in: requestIds } },
      select: {
        material_issue_request_id: true, work_order_id: true, location: { select: { warehouse_id: true } },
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
    db.goods_issue_line.findMany({
      where: { ...ISSUED_OUT, picking_line: { picking_order_id: { in: rows.map((row) => row.picking_order_id) } } },
      select: { goods_issue_line_id: true, goods_issue_id: true, picking_line_id: true, issue_qty: true },
    }),
  ]);
  const covered = await transferCoverage(db, requests.flatMap((request) => (request.work_order_id === null ? [] : [request.work_order_id])));
  const linesOf = new Map(requests.map((request) => [request.material_issue_request_id, request.material_issue_request_line]));
  const issuedOf = new Map<bigint | null, Prisma.Decimal>();
  for (const line of issuedLines) issuedOf.set(line.picking_line_id, (issuedOf.get(line.picking_line_id) ?? ZERO).plus(line.issue_qty));
  const destinationOf = new Map(requests.map((request) => [request.material_issue_request_id, request.location?.warehouse_id]));
  const sent = new Set(rows.filter((row) => row.source_document_type_code === REQUEST && ![undefined, row.warehouse_id].includes(destinationOf.get(row.source_document_id)))
    .map((row) => row.picking_order_id));
  const unreceived = await unreceivedPickingLines(db, issuedLines, new Set(picked.filter((pick) => sent.has(pick.picking_order_id)).map((pick) => pick.picking_line_id)));

  const counts = new Map<bigint, DoneItemCounts>();
  for (const row of rows) {
    const lines = row.source_document_type_code === REQUEST ? (linesOf.get(row.source_document_id) ?? []) : [];
    const needItem = needItemOf(lines);
    const share = new Map<bigint, Prisma.Decimal>();
    const mine = new Map<bigint, Prisma.Decimal>();
    const issued = new Map<bigint, Prisma.Decimal>();
    const toReceive = new Set<bigint>();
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
      if (unreceived.has(pick.picking_line_id)) toReceive.add(itemId);
    }
    const done = (qtyOf: Map<bigint, Prisma.Decimal>) => [...share].filter(([itemId, qty]) => (qtyOf.get(itemId) ?? ZERO).gte(qty)).map(([itemId]) => itemId);
    const issuedItems = done(issued);
    const sentItems = sent.has(row.picking_order_id) ? [...share.keys()].filter((itemId) => issued.get(itemId)?.gt(0)) : [];
    counts.set(row.picking_order_id, {
      picked: done(mine).length, issued: issuedItems.length,
      received: sent.has(row.picking_order_id) ? issuedItems.filter((itemId) => !toReceive.has(itemId)).length : 0,
      sent: sentItems.length, sentReceived: sentItems.filter((itemId) => !toReceive.has(itemId)).length,
    });
  }
  return counts;
}

/** `pickingLineIds` 가운데 내보냈지만 더 받을 양이 남은 피킹 줄. */
async function unreceivedPickingLines(
  db: Prisma.TransactionClient, issuedLines: readonly { goods_issue_line_id: bigint; goods_issue_id: bigint; picking_line_id: bigint | null }[], pickingLineIds: ReadonlySet<bigint | null>,
): Promise<Set<bigint | null>> {
  const own = issuedLines.filter((line) => pickingLineIds.has(line.picking_line_id));
  const issues = await issuesRemaining(db, [...new Set(own.map((line) => line.goods_issue_id))]);
  const left = new Set([...issues.values()].flatMap((issue) => issue.lines.filter((line) => line.remainingQty.gt(0)).map((line) => line.goodsIssueLineId)));
  return new Set(own.filter((line) => left.has(line.goods_issue_line_id)).map((line) => line.picking_line_id));
}
