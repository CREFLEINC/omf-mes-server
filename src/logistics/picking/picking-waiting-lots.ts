import { Prisma } from '@prisma/client';

import { PICKING_SPLIT_SOURCE } from '../../core/lot';
import { ISSUED_OUT_SQL } from '../../core/material-issue/issued-out';

type Db = Prisma.TransactionClient;

/**
 * 열린 지시서마다 출고 대기 LOT 수 — 집었지만 아직 내지 않은 LOT. 세는 줄은 상세의 `pickedLots`(`picking-picked-lots.ts`)와 같다:
 * 피킹 때 나눈 LOT 마다 하나, 나눈 LOT 밖에서 집은 양이 있으면 라인 LOT 하나.
 */
export async function waitingLotCounts(db: Db, scope: { orderIds?: readonly bigint[]; lotNo?: string }): Promise<Map<bigint, number>> {
  const rows = await db.$queryRaw<{ picking_order_id: bigint; lots: number }[]>`
    WITH line AS (
      SELECT pl.picking_order_id, pl.picking_line_id, pl.lot_id, pl.picked_qty
        FROM logistics.picking_line pl JOIN logistics.picking_order po ON po.picking_order_id = pl.picking_order_id
       WHERE po.status_code = 'REGISTERED' AND pl.picked_qty > 0
         ${scope.orderIds === undefined ? Prisma.empty : Prisma.sql`AND po.picking_order_id = ANY(${[...scope.orderIds]}::bigint[])`}
    ), issued AS (
      SELECT gil.picking_line_id, gil.lot_id, sum(gil.issue_qty) AS qty
        FROM line JOIN logistics.goods_issue_line gil ON gil.picking_line_id = line.picking_line_id
        JOIN logistics.goods_issue gi ON gi.goods_issue_id = gil.goods_issue_id
       WHERE ${ISSUED_OUT_SQL} GROUP BY 1, 2
    ), bag AS (
      SELECT line.picking_order_id, line.picking_line_id, l.lot_id, l.initial_qty AS qty, COALESCE(issued.qty, 0) AS issued
        FROM line JOIN trace.lot l ON l.source_type_code = ${PICKING_SPLIT_SOURCE} AND l.source_id = line.picking_line_id
        LEFT JOIN issued ON issued.picking_line_id = line.picking_line_id AND issued.lot_id = l.lot_id
       WHERE l.lifecycle_status_code IS DISTINCT FROM 'VOIDED'
    ), picked AS (
      SELECT picking_order_id, lot_id, qty, issued FROM bag
      UNION ALL
      SELECT line.picking_order_id, line.lot_id,
             line.picked_qty - COALESCE((SELECT sum(bag.qty) FROM bag WHERE bag.picking_line_id = line.picking_line_id), 0),
             COALESCE((SELECT sum(issued.qty) FROM issued WHERE issued.picking_line_id = line.picking_line_id), 0)
               - COALESCE((SELECT sum(bag.issued) FROM bag WHERE bag.picking_line_id = line.picking_line_id), 0)
        FROM line
    )
    SELECT picked.picking_order_id, count(*)::int AS lots
      FROM picked JOIN trace.lot l ON l.lot_id = picked.lot_id
     WHERE picked.qty > picked.issued
       ${scope.lotNo === undefined ? Prisma.empty : Prisma.sql`AND l.lot_no = ${scope.lotNo}`}
     GROUP BY 1`;
  return new Map(rows.map((row) => [row.picking_order_id, row.lots]));
}
