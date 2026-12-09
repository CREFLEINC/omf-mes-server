import { Prisma } from '@prisma/client';

import { transferCoverage } from '../../../core/material-issue/planned-stock';

const ZERO = new Prisma.Decimal(0);

/**
 * 이 지시서가 맡지 않는 양을 요청 줄마다 — 같은 요청의 «다른» 지시서(취소 아님)가 집은 양 + 받은 넘김으로 채워진 양.
 * 보충이 들어와 다시 낸 지시서(W/O 배포 자재 부족 개편 ⑤)는 요청 수량에서 이것을 뺀 만큼만 맡는다. 지시서가 한 장이고
 * 받은 넘김이 없으면 빈 맵이라 지금과 같다. 받은 넘김(⑥ · 사용자 결정 2026-12-10)은 집지 않은 양까지만 채우므로
 * 이 지시서가 이미 집은 양 아래로는 내려가지 않는다.
 */
export async function pickedOnOtherOrders(
  db: Prisma.TransactionClient,
  order: { picking_order_id: bigint; source_document_id: bigint },
): Promise<Map<bigint, Prisma.Decimal>> {
  const rows = await db.picking_line.groupBy({
    by: ['material_issue_request_line_id'],
    where: {
      picking_order: {
        source_document_type_code: 'MATERIAL_ISSUE_REQUEST',
        source_document_id: order.source_document_id,
        status_code: { not: 'CANCELLED' },
        picking_order_id: { not: order.picking_order_id },
      },
    },
    _sum: { picked_qty: true },
  });
  const taken = new Map(rows.flatMap((row) => (row.material_issue_request_line_id === null ? [] : [[row.material_issue_request_line_id, row._sum.picked_qty ?? ZERO] as const])));
  const request = await db.material_issue_request.findUnique({ where: { material_issue_request_id: order.source_document_id }, select: { work_order_id: true } });
  if (request?.work_order_id == null) return taken;
  for (const [lineId, qty] of await transferCoverage(db, [request.work_order_id])) taken.set(lineId, (taken.get(lineId) ?? ZERO).plus(qty));
  return taken;
}

/** 요청 줄의 `requested_qty` 를 이 지시서가 맡을 양으로(다른 지시서가 집은 양을 빼고 0 미만은 0). */
export function forThisOrder<T extends { material_issue_request_line_id: bigint; requested_qty: Prisma.Decimal }>(
  lines: readonly T[],
  other: ReadonlyMap<bigint, Prisma.Decimal>,
): T[] {
  return lines.map((line) => {
    const taken = other.get(line.material_issue_request_line_id);
    return taken === undefined ? line : { ...line, requested_qty: Prisma.Decimal.max(line.requested_qty.minus(taken), ZERO) };
  });
}
