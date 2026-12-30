import { Prisma } from '@prisma/client';

import { PICKING_LINE_ISSUED_SQL } from '../../../core/material-issue/issued-out';
import { transferCoverage } from '../../../core/material-issue/planned-stock';
import { StockShare, itemLevelShares } from '../../../core/material-issue/stock-cover';
import { INVENTORY_AVAILABLE, LOT_JUDGED_QUALITIES, LOT_NORMAL } from '../../../core/picking';

const ZERO = new Prisma.Decimal(0);

type OrderRow = { picking_order_id: bigint; source_document_id: bigint; warehouse_id: bigint; status_code: string; whole_lot: boolean; item_level: boolean };

/**
 * 집을 재고가 없는 열린 통째 지시서(품목 단위 피킹 1단계 ② · 사용자 결정 2026-12-14). 집은 줄이 없고, 이 지시서가 맡은 남은 양이 있는
 * 품목 가운데 그 창고에 집을 수 있는 LOT(다른 열린 지시서가 집은 LOT 제외)이 하나도 없다. PDA 홈 배지는 이 지시서를 세지 않고,
 * 목록은 보이되 화면이 「재고 없음」으로 아래에 둔다. 남은 양 = 요청 − 같은 요청의 취소 아닌 지시서가 집은 양 − 받은 넘김·이관 예정 몫
 * (`forThisOrder` 에서 이 지시서가 집은 양을 뺀 것과 같다 — 집은 줄이 없는 지시서만 보므로).
 * `known` — 부르는 쪽이 이미 나눈 재고(`rows` 의 창고 모두). 없으면 여기서 나눈다.
 */
export async function ordersWithoutStock(
  db: Prisma.TransactionClient, rows: readonly OrderRow[], known?: ReadonlyMap<bigint, StockShare>,
): Promise<Set<bigint>> {
  const [wholeLot, itemLevel] = await Promise.all([wholeLotOrdersWithoutStock(db, rows), itemLevelOrdersWithoutStock(db, rows, known)]);
  return new Set([...wholeLot, ...itemLevel]);
}

/** 품목 단위 지시서 — 집은 것이 없고, 순서대로 나눈 재고(`itemLevelShares`)가 한 줄에도 오지 않았다(사용자 결정 2026-12-26). */
async function itemLevelOrdersWithoutStock(
  db: Prisma.TransactionClient, rows: readonly OrderRow[], known?: ReadonlyMap<bigint, StockShare>,
): Promise<Set<bigint>> {
  const open = rows.filter((row) => row.item_level && row.status_code === 'REGISTERED');
  if (open.length === 0) return new Set();
  const [shares, lines] = await Promise.all([
    known ?? itemLevelShares(db, [...new Set(open.map((row) => row.warehouse_id))]),
    db.material_issue_request_line.findMany({
      where: { material_issue_request_id: { in: open.map((row) => row.source_document_id) } },
      select: {
        material_issue_request_id: true, material_issue_request_line_id: true,
        picking_line: { where: { picked_qty: { gt: 0 }, picking_order: { status_code: { not: 'CANCELLED' } } }, select: { picking_line_id: true } },
      },
    }),
  ]);
  const usable = new Set(lines
    .filter((line) => line.picking_line.length > 0 || shares.get(line.material_issue_request_line_id)?.coveredQty.gt(0))
    .map((line) => line.material_issue_request_id));
  return new Set(open.filter((row) => !usable.has(row.source_document_id)).map((row) => row.picking_order_id));
}

async function wholeLotOrdersWithoutStock(db: Prisma.TransactionClient, rows: readonly OrderRow[]): Promise<Set<bigint>> {
  const open = rows.filter((row) => row.whole_lot && row.status_code === 'REGISTERED');
  if (open.length === 0) return new Set();
  const picked = await db.picking_line.findMany({
    where: { picking_order_id: { in: open.map((row) => row.picking_order_id) }, picked_qty: { gt: 0 } },
    select: { picking_order_id: true },
    distinct: ['picking_order_id'],
  });
  const touched = new Set(picked.map((row) => row.picking_order_id));
  const idle = open.filter((row) => !touched.has(row.picking_order_id));
  if (idle.length === 0) return new Set();

  const lines = await db.material_issue_request_line.findMany({
    where: { material_issue_request_id: { in: [...new Set(idle.map((row) => row.source_document_id))] } },
    select: {
      material_issue_request_line_id: true, material_issue_request_id: true, item_id: true, requested_qty: true,
      material_issue_request: { select: { work_order_id: true } },
      picking_line: { where: { picking_order: { status_code: { not: 'CANCELLED' } } }, select: { picked_qty: true } },
    },
  });
  const workOrderIds = [...new Set(lines.flatMap((line) => (line.material_issue_request.work_order_id === null ? [] : [line.material_issue_request.work_order_id])))];
  const covered = workOrderIds.length === 0 ? new Map<bigint, Prisma.Decimal>() : await transferCoverage(db, workOrderIds);
  const needed = new Map<bigint, Set<bigint>>();
  for (const line of lines) {
    const picks = line.picking_line.reduce((sum, pick) => sum.plus(pick.picked_qty), ZERO);
    if (line.requested_qty.minus(picks).minus(covered.get(line.material_issue_request_line_id) ?? ZERO).lte(0)) continue;
    needed.set(line.material_issue_request_id, (needed.get(line.material_issue_request_id) ?? new Set()).add(line.item_id));
  }
  const itemIds = [...new Set([...needed.values()].flatMap((items) => [...items]))];
  const warehouseIds = [...new Set(idle.map((row) => row.warehouse_id))];
  const stocked = itemIds.length === 0 ? [] : await db.$queryRaw<{ warehouse_id: bigint; item_id: bigint }[]>`
    SELECT DISTINCT b.warehouse_id, b.item_id FROM inventory.inventory_balance b
      JOIN trace.lot l ON l.lot_id = b.lot_id
     WHERE b.warehouse_id = ANY(${warehouseIds}::bigint[]) AND b.item_id = ANY(${itemIds}::bigint[])
       AND b.quality_status_code = ANY(${LOT_JUDGED_QUALITIES}::text[]) AND b.inventory_status_code = ${INVENTORY_AVAILABLE}
       AND b.available_qty > 0 AND l.status_code = ${LOT_NORMAL}
       AND NOT EXISTS (SELECT 1 FROM trace.lot_hold h WHERE h.lot_id = b.lot_id AND h.released_at IS NULL)
       AND NOT EXISTS (SELECT 1 FROM logistics.picking_line pl
             JOIN logistics.picking_order po ON po.picking_order_id = pl.picking_order_id
            WHERE pl.lot_id = b.lot_id AND po.status_code = 'REGISTERED'
              AND pl.picked_qty > ${PICKING_LINE_ISSUED_SQL})`;
  const has = new Set(stocked.map((row) => `${row.warehouse_id}:${row.item_id}`));
  return new Set(idle
    .filter((row) => ![...(needed.get(row.source_document_id) ?? [])].some((itemId) => has.has(`${row.warehouse_id}:${itemId}`)))
    .map((row) => row.picking_order_id));
}
