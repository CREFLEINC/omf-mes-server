import { Prisma } from '@prisma/client';

import { pickBalances } from '../inventory-posting/reservation-qty';

/**
 * 통째 지시서(피처 021)의 집은 줄을 되돌린다 — 잔액의 picked 와 줄의 picked 를 `picked_qty` 만큼 내린다(R-5 집기 취소 · R-9 닫힘).
 * 통째 집기는 위치마다 집을 수 있는 잔액 행을 모두 집어 줄 하나(합계)로 두므로(정상·검사 대기 두 행일 수 있다) 줄 양을 그
 * 위치의 집은 행들에 걸쳐 id 순으로 되돌린다. 지금 규칙 지시서는 닫혀도 집은 양을 그대로 둔다(F-12) — 부르는 쪽이 통째 지시서 줄만 넘긴다.
 */
export interface PickedLine {
  picking_line_id: bigint;
  /** 되돌릴 양 — 집었지만 아직 출고되지 않은 양. */
  item_id: bigint;
  lot_id: bigint;
  location_id: bigint;
  picked_qty: Prisma.Decimal;
  warehouse_id: bigint;
}

interface Row {
  legal_entity_id: bigint; business_unit_id: bigint; plant_id: bigint; warehouse_id: bigint; location_id: bigint; item_id: bigint;
  lot_id: bigint; quality_status_code: string; inventory_status_code: string; ownership_type_code: string; owner_partner_id: bigint | null;
  picked_qty: Prisma.Decimal;
}

export async function releasePickedLines(tx: Prisma.TransactionClient, lines: readonly PickedLine[]): Promise<void> {
  const picked = lines.filter((line) => line.picked_qty.gt(0));
  if (picked.length === 0) return;
  // 한 문장·id 순으로 잠근다 — 출고·피킹의 잔액 잠금과 같은 순서(balance-lock.ts).
  const keys = picked.map((l) => Prisma.sql`(${l.warehouse_id}::bigint, ${l.location_id}::bigint, ${l.item_id}::bigint, ${l.lot_id}::bigint)`);
  const rows = await tx.$queryRaw<Row[]>`
    SELECT legal_entity_id, business_unit_id, plant_id, warehouse_id, location_id, item_id, lot_id,
           quality_status_code, inventory_status_code, ownership_type_code, owner_partner_id, picked_qty
      FROM inventory.inventory_balance
     WHERE (warehouse_id, location_id, item_id, lot_id) IN (VALUES ${Prisma.join(keys)})
     ORDER BY inventory_balance_id
       FOR UPDATE`;
  for (const line of picked) {
    let left = line.picked_qty;
    for (const row of rows) {
      if (left.lte(0)) break;
      if (row.warehouse_id !== line.warehouse_id || row.location_id !== line.location_id || row.item_id !== line.item_id || row.lot_id !== line.lot_id) continue;
      const take = Prisma.Decimal.min(left, new Prisma.Decimal(row.picked_qty));
      if (take.lte(0)) continue;
      row.picked_qty = new Prisma.Decimal(row.picked_qty).minus(take);
      left = left.minus(take);
      await pickBalances(tx, [{
        dimension: {
          legalEntityId: row.legal_entity_id, businessUnitId: row.business_unit_id, plantId: row.plant_id, warehouseId: row.warehouse_id,
          locationId: row.location_id, itemId: row.item_id, lotId: row.lot_id, qualityStatusCode: row.quality_status_code,
          inventoryStatusCode: row.inventory_status_code, ownershipTypeCode: row.ownership_type_code, ownerPartnerId: row.owner_partner_id,
        },
        delta: take.negated(),
        inventoryReservationId: null,
        field: 'lotId',
      }]);
    }
    if (left.gt(0)) throw new Error(`집은 잔액 행을 찾지 못했다: 피킹 줄 ${line.picking_line_id}`);
    await tx.picking_line.update({
      where: { picking_line_id: line.picking_line_id },
      data: { picked_qty: { decrement: line.picked_qty }, version_no: { increment: 1 }, updated_at: new Date() },
    });
  }
}

/** 통째 요청의 열린 지시서에서 집었지만 출고 안 한 양(줄마다) — 닫힘·취소 때(R-9 · I-5). 지금 규칙 요청은 빈 목록. */
export async function openWholeLotPicks(tx: Prisma.TransactionClient, requestId: bigint): Promise<PickedLine[]> {
  const rows = await tx.$queryRaw<PickedLine[]>`
    SELECT pl.picking_line_id, pl.item_id, pl.lot_id, pl.location_id, po.warehouse_id,
           pl.picked_qty - COALESCE((SELECT sum(gil.issue_qty) FROM logistics.goods_issue_line gil
             JOIN logistics.goods_issue gi ON gi.goods_issue_id = gil.goods_issue_id
            WHERE gil.picking_line_id = pl.picking_line_id AND gi.status_code = 'POSTED'), 0) AS picked_qty
      FROM logistics.picking_line pl
      JOIN logistics.picking_order po ON po.picking_order_id = pl.picking_order_id
      JOIN logistics.material_issue_request mir ON mir.material_issue_request_id = po.source_document_id
     WHERE po.source_document_type_code = 'MATERIAL_ISSUE_REQUEST' AND po.source_document_id = ${requestId}
       AND po.status_code = 'REGISTERED' AND mir.whole_lot AND pl.picked_qty > 0
     ORDER BY pl.picking_line_id`;
  return rows.map((row) => ({ ...row, picked_qty: new Prisma.Decimal(row.picked_qty) }));
}
