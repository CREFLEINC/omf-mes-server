import { Prisma } from '@prisma/client';

import { PICKING_SPLIT_SOURCE } from '../../core/lot';
import { ISSUED_OUT_SQL } from '../../core/material-issue/issued-out';
import { EXPIRES_MS } from './picking-zone.service';

type Db = Prisma.TransactionClient;

export interface WaitingCounts {
  lots: number;
  /** 스캔할 라벨 — 대차에 실리지 않은 LOT 하나하나 + 대차 한 대씩. */
  labels: number;
  /** 그 가운데 PDA 들이 스캔해 둔 라벨 — 상세의 `issueScans`(`waitingScans`)를 단말 구분 없이 센 것과 같다. */
  scannedLabels: number;
}

/**
 * 열린 지시서마다 출고 대기 LOT 수 — 집었지만 아직 내지 않은 LOT. 세는 줄은 상세의 `pickedLots`(`picking-picked-lots.ts`)와 같다:
 * 피킹 때 나눈 LOT 마다 하나, 나눈 LOT 밖에서 집은 양이 있으면 라인 LOT 하나. `lotNo` 로 좁히면 그 LOT 만 센다.
 */
export async function waitingCounts(db: Db, scope: { orderIds?: readonly bigint[]; lotNo?: string }): Promise<Map<bigint, WaitingCounts>> {
  const rows = await db.$queryRaw<(WaitingCounts & { picking_order_id: bigint })[]>`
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
      SELECT picking_order_id, picking_line_id, lot_id, qty, issued FROM bag
      UNION ALL
      SELECT line.picking_order_id, line.picking_line_id, line.lot_id,
             line.picked_qty - COALESCE((SELECT sum(bag.qty) FROM bag WHERE bag.picking_line_id = line.picking_line_id), 0),
             COALESCE((SELECT sum(issued.qty) FROM issued WHERE issued.picking_line_id = line.picking_line_id), 0)
               - COALESCE((SELECT sum(bag.issued) FROM bag WHERE bag.picking_line_id = line.picking_line_id), 0)
        FROM line
    ), waiting AS (
      SELECT picked.picking_order_id, picked.picking_line_id, picked.lot_id,
             (SELECT max(cl.picking_cart_id) FROM logistics.picking_cart_lot cl
               WHERE cl.picking_line_id = picked.picking_line_id AND cl.lot_id = picked.lot_id) AS cart_id
        FROM picked JOIN trace.lot l ON l.lot_id = picked.lot_id
       WHERE picked.qty > picked.issued
         ${scope.lotNo === undefined ? Prisma.empty : Prisma.sql`AND l.lot_no = ${scope.lotNo}`}
    ), scan AS (
      SELECT picking_order_id, lots, picking_cart_ids FROM logistics.picking_issue_scan
       WHERE updated_at > ${new Date(Date.now() - EXPIRES_MS)} AND picking_order_id IN (SELECT picking_order_id FROM line)
    ), scanned_lot AS (
      SELECT DISTINCT scan.picking_order_id, (lot ->> 'pickingLineId')::bigint AS picking_line_id, (lot ->> 'lotId')::bigint AS lot_id
        FROM scan, jsonb_array_elements(scan.lots) lot
    ), scanned_cart AS (
      SELECT DISTINCT scan.picking_order_id, cart::bigint AS cart_id
        FROM scan, jsonb_array_elements_text(scan.picking_cart_ids) cart
    )
    SELECT w.picking_order_id, count(*)::int AS lots,
           (count(*) FILTER (WHERE w.cart_id IS NULL) + count(DISTINCT w.cart_id))::int AS labels,
           (count(sl.lot_id) FILTER (WHERE w.cart_id IS NULL) + count(DISTINCT sc.cart_id))::int AS "scannedLabels"
      FROM waiting w
      LEFT JOIN scanned_lot sl USING (picking_order_id, picking_line_id, lot_id)
      LEFT JOIN scanned_cart sc ON sc.picking_order_id = w.picking_order_id AND sc.cart_id = w.cart_id
     GROUP BY 1`;
  return new Map(rows.map(({ picking_order_id, ...counts }) => [picking_order_id, counts]));
}
