import { Prisma } from '@prisma/client';

import { CLOSED_ORDER_STATUSES } from '../purchase-order/purchase-order-receipt';

export interface OpenPoKey {
  plantId: bigint;
  supplierId: bigint;
  itemId: bigint;
  uomId: bigint;
}

export function openPoKeyOf(key: OpenPoKey): string {
  return `${String(key.plantId)}:${String(key.supplierId)}:${String(key.itemId)}:${String(key.uomId)}`;
}

/**
 * 열린 발주 남은 한도 = Σ max(0, 발주 + 초과 허용 − 받은 양) — 입하 마감 자동 배정(R-22)의 후보 범위·한도와 같다(omf-all-around#494 S-3).
 * 받은 양은 입하 마감 때 오르므로 입하 중인 입하 LOT 의 양은 빠지지 않고, 마감된 입하 LOT 은 자기 배정이 이미 빠진 값이다.
 */
export async function openPoQtyByKey(db: Prisma.TransactionClient, keys: readonly OpenPoKey[]): Promise<Map<string, number>> {
  const unique = [...new Map(keys.map((key) => [openPoKeyOf(key), key])).values()];
  if (unique.length === 0) return new Map();
  const tuples = Prisma.join(unique.map((key) =>
    Prisma.sql`(${key.plantId}::bigint, ${key.supplierId}::bigint, ${key.itemId}::bigint, ${key.uomId}::bigint)`));
  const rows = await db.$queryRaw<{ plant_id: bigint; supplier_id: bigint; item_id: bigint; uom_id: bigint; qty: Prisma.Decimal }[]>`
    SELECT po.plant_id, po.supplier_id, pol.item_id, pol.uom_id,
           sum(greatest(0, pol.ordered_qty + pol.tolerance_over_qty - pol.received_qty)) AS qty
      FROM logistics.purchase_order_line pol
      JOIN logistics.purchase_order po ON po.purchase_order_id = pol.purchase_order_id
     WHERE pol.cancelled_at IS NULL AND po.status_code NOT IN (${Prisma.join(CLOSED_ORDER_STATUSES)})
       AND (po.plant_id, po.supplier_id, pol.item_id, pol.uom_id) IN (${tuples})
     GROUP BY 1, 2, 3, 4`;
  return new Map(rows.map((row) => [
    openPoKeyOf({ plantId: row.plant_id, supplierId: row.supplier_id, itemId: row.item_id, uomId: row.uom_id }), Number(row.qty),
  ]));
}
