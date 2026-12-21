import { Prisma } from '@prisma/client';

import { ERROR_CODE, field, one } from '../../../common/errors';
import type { PostingLine } from '../../../core/inventory-posting';
import { lockBalancesByItemLot } from '../../../core/inventory-posting/balance-lock';

type Db = Prisma.TransactionClient;
const PRODUCTION_WAREHOUSE = 'PRODUCTION';

/** 채움 차감 계획 — 가용이 모자라면 `lines` 가 `null` 이다(있는 만큼도 빼지 않는다 · 이야기 3-3). */
export interface FillStock {
  lines: PostingLine[] | null;
  available: Prisma.Decimal;
}

/**
 * 채움 재고(피처 020 FR-011·012 · R-7) — 그 LOT 잔액 행 중 줄일 곳. `balanceId` 를 주면 그 행만, 없으면 생산 창고 행 먼저(행 id 순).
 * 고른 행들의 가용 합 ≥ 수량이면 앞에서부터 덜어 원장 줄(from 만 = 차감)을 만든다. `lock` 은 트랜잭션 안에서만 켠다.
 */
export async function fillStock(
  db: Db, lot: { itemId: bigint; lotId: bigint; uomId: bigint }, qty: Prisma.Decimal, balanceId: number | undefined, lock: boolean,
): Promise<FillStock> {
  if (lock) await lockBalancesByItemLot(db, lot.itemId, lot.lotId);
  const rows = await db.inventory_balance.findMany({
    // 이동 중 행은 아직 받지 않은 양이라 채울 재고가 아니다.
    where: { item_id: lot.itemId, lot_id: lot.lotId, inventory_status_code: { not: 'IN_TRANSIT' } },
    select: {
      inventory_balance_id: true, warehouse_id: true, location_id: true, quality_status_code: true, inventory_status_code: true,
      ownership_type_code: true, owner_partner_id: true, available_qty: true, warehouse: { select: { warehouse_type_code: true } },
    },
    orderBy: { inventory_balance_id: 'asc' },
  });
  const rank = (row: (typeof rows)[number]) => (row.warehouse.warehouse_type_code === PRODUCTION_WAREHOUSE ? 0 : 1);
  const candidates = balanceId === undefined
    ? [...rows].sort((a, b) => rank(a) - rank(b))
    : rows.filter((row) => row.inventory_balance_id === BigInt(balanceId));
  if (candidates.length === 0 && balanceId !== undefined) throw one(field('balanceId', ERROR_CODE.INVALID, '이 LOT 의 재고 행이 아닙니다.'));
  const availableOf = (row: (typeof rows)[number]) => Prisma.Decimal.max(0, new Prisma.Decimal(row.available_qty ?? 0));
  const available = candidates.reduce((acc, row) => acc.plus(availableOf(row)), new Prisma.Decimal(0));
  if (available.lessThan(qty)) return { lines: null, available };
  const lines: PostingLine[] = [];
  let left = qty;
  for (const row of candidates) {
    if (left.lessThanOrEqualTo(0)) break;
    const take = Prisma.Decimal.min(left, availableOf(row));
    if (take.lessThanOrEqualTo(0)) continue;
    lines.push({
      itemId: Number(lot.itemId), lotId: Number(lot.lotId), qty: take.toNumber(), uomId: Number(lot.uomId), ownershipTypeCode: row.ownership_type_code,
      ...(row.owner_partner_id === null ? {} : { ownerPartnerId: Number(row.owner_partner_id) }),
      from: { warehouseId: Number(row.warehouse_id), locationId: Number(row.location_id), qualityStatusCode: row.quality_status_code, inventoryStatusCode: row.inventory_status_code },
    });
    left = left.minus(take);
  }
  return { lines, available };
}
