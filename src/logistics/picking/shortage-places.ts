import { Prisma } from '@prisma/client';

export interface ShortagePlace {
  locationId: number;
  locationCode: string;
  locationAlias: string | null;
  shortageQty: number;
}

/** 이 창고에서 이 LOT 에 「실재고 부족」이 적힌 위치(사용자 승인 2027-01-01). 호출자가 이 LOT 의 잔액을 이미 잠갔다. */
export async function shortagePlaces(tx: Prisma.TransactionClient, warehouseId: bigint, lotId: bigint): Promise<ShortagePlace[]> {
  const rows = await tx.$queryRaw<{ location_id: bigint; location_code: string; alias_name: string | null; qty: Prisma.Decimal }[]>`
    SELECT l.location_id, l.location_code, l.alias_name, SUM(b.blocked_qty) AS qty
      FROM inventory.inventory_balance b JOIN mdm.location l ON l.location_id = b.location_id
     WHERE b.warehouse_id = ${warehouseId} AND b.lot_id = ${lotId} AND b.blocked_qty > 0
     GROUP BY l.location_id, l.location_code, l.alias_name ORDER BY l.location_code`;
  return rows.map((row) => ({ locationId: Number(row.location_id), locationCode: row.location_code, locationAlias: row.alias_name, shortageQty: Number(row.qty) }));
}
