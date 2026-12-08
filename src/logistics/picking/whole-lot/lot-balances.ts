import { Prisma } from '@prisma/client';

import { LOT_JUDGED_QUALITIES, LOT_NORMAL, INVENTORY_AVAILABLE } from '../../../core/picking';
import { LockedBalanceRow, lockBalancesByItemLot } from '../../../core/inventory-posting/balance-lock';

/**
 * 통째 집기의 잔액 판정(피처 021 R-4 · F-2·F-8). 출하 LOT 통째 피킹(`shipment-lot-pick.service.ts`)처럼 LOT 의 잔액 행을
 * 전부 잠그고 이 창고로 거른다.
 */

/** 그 LOT 의 이 창고 잔액 행(보유 > 0)과 그중 집을 수 있는 행(F-2 의 행 조건 — LOT 판정·보류는 따로 본다). */
export async function lockLotInWarehouse(
  tx: Prisma.TransactionClient,
  input: { itemId: bigint; lotId: bigint; warehouseId: bigint },
): Promise<{ held: LockedBalanceRow[]; pickable: LockedBalanceRow[] }> {
  const rows = (await lockBalancesByItemLot(tx, input.itemId, input.lotId)).filter((row) => row.warehouseId === input.warehouseId);
  const held = rows.filter((row) => new Prisma.Decimal(row.on_hand_qty).gt(0));
  const pickable = held.filter((row) =>
    LOT_JUDGED_QUALITIES.includes(row.quality_status_code) && row.inventory_status_code === INVENTORY_AVAILABLE
    && row.available_qty !== null && new Prisma.Decimal(row.available_qty).gt(0));
  return { held, pickable };
}

/** 피킹할 수 없는 LOT 의 사유 — LOT 판정·미해제 보류. 둘 다 아니면 null(행 조건은 호출자가 본다). */
export async function lotBlockReason(tx: Prisma.TransactionClient, lot: { lot_id: bigint; status_code: string }): Promise<string | null> {
  if ((await tx.lot_hold.count({ where: { lot_id: lot.lot_id, released_at: null } })) > 0) return 'HELD';
  if (lot.status_code === LOT_NORMAL) return null;
  return lot.status_code === 'INSPECTION_PENDING' ? 'PENDING' : lot.status_code;
}

/**
 * 다른 열린 지시서가 집은 LOT(I-1) — 같은 LOT 을 가리키는 다른 REGISTERED 지시서 줄에 아직 출고되지 않은 집은 양이 있다.
 * 통째 집기는 가용을 0 으로 만들어 「재고 없음」으로만 보이므로 사유(지시서 번호)를 보이려고 명시적으로 본다.
 */
export async function pickedElsewhere(tx: Prisma.TransactionClient, lotId: bigint, pickingOrderId: bigint): Promise<string | null> {
  const [row] = await tx.$queryRaw<{ picking_order_no: string }[]>`
    SELECT po.picking_order_no FROM logistics.picking_line pl
      JOIN logistics.picking_order po ON po.picking_order_id = pl.picking_order_id
     WHERE pl.lot_id = ${lotId} AND po.status_code = 'REGISTERED' AND po.picking_order_id <> ${pickingOrderId}
       AND pl.picked_qty > COALESCE((SELECT sum(gil.issue_qty) FROM logistics.goods_issue_line gil
             JOIN logistics.goods_issue gi ON gi.goods_issue_id = gil.goods_issue_id
            WHERE gil.picking_line_id = pl.picking_line_id AND gi.status_code = 'POSTED'), 0)
     ORDER BY po.picking_order_id LIMIT 1`;
  return row?.picking_order_no ?? null;
}

/** 지금 이 창고에서 집을 수 있는 LOT(#469) — 품목과 함께. */
export interface PickableLot {
  itemId: bigint;
  lotId: bigint;
}

/**
 * 이 창고에서 **지금 집을 수 있는 LOT** — 집을 수 있는 잔액(F-2)이 있고, LOT 판정 정상 · 미해제 보류 없음 · 다른 열린 지시서가
 * 집지 않았다. 이 지시서가 이미 집은 LOT 은 가용이 0 이라 저절로 빠진다.
 */
export async function pickableLots(
  db: Prisma.TransactionClient,
  input: { warehouseId: bigint; itemIds: bigint[]; pickingOrderId: bigint },
): Promise<PickableLot[]> {
  if (input.itemIds.length === 0) return [];
  const rows = await db.$queryRaw<{ item_id: bigint; lot_id: bigint }[]>`
    SELECT DISTINCT b.item_id, b.lot_id FROM inventory.inventory_balance b
      JOIN trace.lot l ON l.lot_id = b.lot_id
     WHERE b.warehouse_id = ${input.warehouseId} AND b.item_id = ANY(${input.itemIds}::bigint[])
       AND b.quality_status_code = ANY(${LOT_JUDGED_QUALITIES}::text[]) AND b.inventory_status_code = ${INVENTORY_AVAILABLE}
       AND b.available_qty > 0 AND l.status_code = ${LOT_NORMAL}
       AND NOT EXISTS (SELECT 1 FROM trace.lot_hold h WHERE h.lot_id = b.lot_id AND h.released_at IS NULL)
       AND NOT EXISTS (SELECT 1 FROM logistics.picking_line pl
             JOIN logistics.picking_order po ON po.picking_order_id = pl.picking_order_id
            WHERE pl.lot_id = b.lot_id AND po.status_code = 'REGISTERED' AND po.picking_order_id <> ${input.pickingOrderId}
              AND pl.picked_qty > COALESCE((SELECT sum(gil.issue_qty) FROM logistics.goods_issue_line gil
                    JOIN logistics.goods_issue gi ON gi.goods_issue_id = gil.goods_issue_id
                   WHERE gil.picking_line_id = pl.picking_line_id AND gi.status_code = 'POSTED'), 0))`;
  return rows.map((row) => ({ itemId: row.item_id, lotId: row.lot_id }));
}

/** 더 집을 LOT 이 없는 품목(「다 집음」의 둘째 갈래 · FR-011) — `itemIds` 중 집을 수 있는 LOT 이 하나도 없는 품목. */
export function exhaustedOf(itemIds: readonly bigint[], pickable: readonly PickableLot[]): Set<bigint> {
  const stocked = new Set(pickable.map((lot) => lot.itemId));
  return new Set(itemIds.filter((itemId) => !stocked.has(itemId)));
}

/** 더 집을 LOT 이 없는 품목 — 집을 수 있는 LOT(`pickableLots`)이 없는 품목. */
export async function exhaustedItems(
  db: Prisma.TransactionClient,
  input: { warehouseId: bigint; itemIds: bigint[]; pickingOrderId: bigint },
): Promise<Set<bigint>> {
  return exhaustedOf(input.itemIds, await pickableLots(db, input));
}
