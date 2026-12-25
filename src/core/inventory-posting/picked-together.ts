import { Prisma } from '@prisma/client';

import type { BalanceDimension } from './reservation-qty';

/** 잔액 행 하나에 모은 `picked_qty` 변화 — 같은 행을 겨냥한 것을 합쳤다. `hits` 는 합친 건수다(`version_no` 를 그만큼 올린다). */
export interface PickedRow {
  dimension: BalanceDimension;
  delta: Prisma.Decimal;
  hits: number;
}

/**
 * 같은 잔액 행을 겨냥한 변화를 합친다. 한 행에 올리기와 내리기가 섞이면 `null` 이다 — 하한이 가는 방향마다 달라
 * (올릴 때는 가용, 내릴 때는 집힌 양) 합치면 차례대로 옮길 때 막히던 것이 지나간다.
 */
export function sumPickedByRow(moves: readonly Pick<PickedRow, 'dimension' | 'delta'>[]): PickedRow[] | null {
  const rows = new Map<string, PickedRow>();
  for (const { dimension: d, delta } of moves) {
    const key = [d.legalEntityId, d.businessUnitId, d.plantId, d.warehouseId, d.locationId, d.itemId, d.lotId ?? 0n,
      d.qualityStatusCode, d.inventoryStatusCode, d.ownershipTypeCode, d.ownerPartnerId ?? 0n].join('|');
    const seen = rows.get(key);
    if (seen !== undefined && seen.delta.isNegative() !== delta.isNegative()) return null;
    rows.set(key, { dimension: d, delta: delta.plus(seen?.delta ?? 0), hits: (seen?.hits ?? 0) + 1 });
  }
  return [...rows.values()];
}

/**
 * 행마다 `picked_qty` 를 한 문장으로 옮기고 옮긴 행 수를 준다. 행마다 왕복하면 소포장 500봉지 피킹 · 출고가 이것만 500번이다.
 * ⭐ «모든» 행이 하한을 지날 때만 옮긴다(통과한 행 수를 먼저 한 번 센다) — 하나라도 막히면 0행이라, 호출자가 한 건씩 다시 돌려 지금과 같은
 * 줄에서 같은 400 을 낸다. 일부만 옮기면 어느 줄이 막혔는지 차례대로 옮긴 것과 다르게 짚게 된다.
 * 하한은 한 건씩일 때와 같다 — 올릴 때는 가용, 내릴 때는 집힌 양. 같은 방향만 합쳤으므로 「합이 처음 값 이하」와
 * 「걸음마다 통과」가 같은 말이다.
 * ⛔ 잠그지 않는다 — 호출자가 이미 잠근 행이다(`reservation-qty.ts` 머리 주석).
 */
export async function movePickedTogether(tx: Prisma.TransactionClient, rows: readonly PickedRow[]): Promise<number> {
  const column = (pick: (row: PickedRow) => bigint | number | string | Prisma.Decimal | null) =>
    rows.map((row) => pick(row)?.toString() ?? null);
  const sameRow = Prisma.sql`b.legal_entity_id = v.le AND b.business_unit_id = v.bu AND b.plant_id = v.plant
        AND b.warehouse_id = v.wh AND b.location_id = v.loc AND b.item_id = v.item
        AND COALESCE(b.lot_id, 0::bigint) = COALESCE(v.lot, 0::bigint)
        AND b.quality_status_code = v.quality AND b.inventory_status_code = v.status
        AND b.ownership_type_code = v.ownership
        AND COALESCE(b.owner_partner_id, 0::bigint) = COALESCE(v.owner, 0::bigint)`;
  const floor = Prisma.sql`CASE WHEN v.delta > 0 THEN b.available_qty >= v.delta ELSE b.picked_qty >= -v.delta END`;
  const moved = await tx.$queryRaw<{ inventory_balance_id: bigint }[]>`
    WITH v AS (
      SELECT * FROM unnest(
        ${column((r) => r.dimension.legalEntityId)}::bigint[], ${column((r) => r.dimension.businessUnitId)}::bigint[],
        ${column((r) => r.dimension.plantId)}::bigint[], ${column((r) => r.dimension.warehouseId)}::bigint[],
        ${column((r) => r.dimension.locationId)}::bigint[], ${column((r) => r.dimension.itemId)}::bigint[],
        ${column((r) => r.dimension.lotId)}::bigint[], ${column((r) => r.dimension.qualityStatusCode)}::text[],
        ${column((r) => r.dimension.inventoryStatusCode)}::text[], ${column((r) => r.dimension.ownershipTypeCode)}::text[],
        ${column((r) => r.dimension.ownerPartnerId)}::bigint[], ${column((r) => r.delta)}::numeric[],
        ${column((r) => r.hits)}::int[]
      ) AS v(le, bu, plant, wh, loc, item, lot, quality, status, ownership, owner, delta, hits)
    )
    UPDATE inventory.inventory_balance b
       SET picked_qty = b.picked_qty + v.delta, version_no = b.version_no + v.hits
      FROM v
     WHERE ${sameRow} AND ${floor}
       AND (SELECT count(*) FROM v JOIN inventory.inventory_balance b ON ${sameRow} WHERE ${floor}) = ${rows.length}::bigint
    RETURNING b.inventory_balance_id`;
  return moved.length;
}
