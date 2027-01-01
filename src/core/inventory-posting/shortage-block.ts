import { Prisma } from '@prisma/client';

/** 「실재고 부족」(사용자 승인 2027-01-01) — 잔액 행들의 가용을 모두 묶는다. 보유와 원장은 그대로다. ⛔ 호출자가 그 행을 잠그고 가용을 읽은 뒤에 부른다. */
export async function blockAvailable(tx: Prisma.TransactionClient, balanceIds: readonly bigint[]): Promise<void> {
  await tx.$executeRaw`
    UPDATE inventory.inventory_balance
       SET blocked_qty = blocked_qty + available_qty, version_no = version_no + 1, updated_at = clock_timestamp()
     WHERE inventory_balance_id = ANY(${[...balanceIds]}::bigint[])`;
}

export interface ShortageRelease {
  statusCode: 'CANCELLED' | 'ADJUSTED';
  releasedBy: bigint | null;
  releasedWorkerId: bigint | null;
  inventoryAdjustmentId: bigint | null;
}

/**
 * 잔액 행들에 걸린 열린 실재고 부족을 모두 풀고 묶은 수량을 가용으로 되돌린다. 푼 수량 합을 준다.
 * ⛔ 부르기 전에 그 잔액 행을 잠근다 — 기록도 잔액 행을 잠근 뒤에 쓰므로 그래야 푸는 사이에 새 기록이 끼지 않는다.
 */
export async function releaseShortages(
  tx: Prisma.TransactionClient, balanceIds: readonly bigint[], release: ShortageRelease,
): Promise<Prisma.Decimal> {
  const [{ qty }] = await tx.$queryRaw<{ qty: Prisma.Decimal }[]>`
    WITH released AS (
      UPDATE inventory.stock_shortage_line
         SET status_code = ${release.statusCode}, released_at = clock_timestamp(), released_by = ${release.releasedBy},
             released_worker_id = ${release.releasedWorkerId}, inventory_adjustment_id = ${release.inventoryAdjustmentId}
       WHERE inventory_balance_id = ANY(${[...balanceIds]}::bigint[]) AND status_code = 'OPEN'
      RETURNING inventory_balance_id, qty
    ), per_balance AS (
      SELECT inventory_balance_id, sum(qty) AS qty FROM released GROUP BY inventory_balance_id
    ), freed AS (
      UPDATE inventory.inventory_balance b
         SET blocked_qty = b.blocked_qty - p.qty, version_no = b.version_no + 1, updated_at = clock_timestamp()
        FROM per_balance p WHERE p.inventory_balance_id = b.inventory_balance_id
    )
    SELECT COALESCE(sum(qty), 0) AS qty FROM per_balance`;
  return new Prisma.Decimal(qty);
}
