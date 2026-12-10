import { Prisma } from '@prisma/client';

const ZERO = new Prisma.Decimal(0);

/** 확정 까닭 — 표 `work_order_transfer_plan.settle_reason_code` CHECK 와 같다. */
export type SettleReason = 'STEP_DONE' | 'RECEIVER_STARTED' | 'SENDER_CANCELLED' | 'SENDER_FINALIZED' | 'RECEIVER_CLOSED';

export interface SettledPlan {
  planId: bigint;
  fromWorkOrderId: bigint;
  toWorkOrderId: bigint;
  itemId: bigint;
  uomId: bigint;
  plannedQty: Prisma.Decimal;
  /** 같은 두 W/O · 품목의 실제 이관(취소 안 된 것) 합. */
  transferredQty: Prisma.Decimal;
}

/**
 * 살아 있는 이관 예정을 닫는다(C안 · 사용자 결정 2026-12-10) — 닫은 뒤로는 받는 W/O 의 충당에 실제 이관만 남는다.
 * `from` 이면 그 W/O 에서 나가는 예정, `to` 면 그 W/O 로 들어오는 예정이다. 이 호출이 닫은 것만 돌려준다 — 이미 닫힌 예정은
 * 건드리지 않아 두 번 불러도 한 번만 닫힌다. 모자란 양의 피킹 다시는 채번이 트랜잭션 밖이라 부르는 쪽이 커밋 뒤에 한다.
 */
export async function settleCarryover(
  tx: Prisma.TransactionClient,
  scope: { from: bigint } | { to: bigint },
  reason: SettleReason,
  actor: { appUserId: number | null; workerId: bigint | null },
): Promise<SettledPlan[]> {
  const byScope = 'from' in scope
    ? Prisma.sql`from_work_order_id = ${scope.from}`
    : Prisma.sql`to_work_order_id = ${scope.to}`;
  // 같은 보내는 W/O 의 예정 잡기(`planCarryover`)와 줄을 세운다 — 닫는 사이에 새 예정이 살아 있는 채로 남지 않게.
  if ('from' in scope) await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`wotp:${scope.from}`}, 0))::text`;
  const rows = await tx.$queryRaw<{ id: bigint; from_id: bigint; to_id: bigint; item_id: bigint; uom_id: bigint; planned_qty: Prisma.Decimal }[]>`
    UPDATE production.work_order_transfer_plan
       SET status_code = 'SETTLED', settled_at = clock_timestamp(), settle_reason_code = ${reason},
           settled_by = CAST(${actor.appUserId} AS bigint), settled_worker_id = CAST(${actor.workerId} AS bigint)
     WHERE status_code = 'PLANNED' AND ${byScope}
    RETURNING work_order_transfer_plan_id AS id, from_work_order_id AS from_id, to_work_order_id AS to_id, item_id, uom_id, planned_qty`;
  if (rows.length === 0) return [];
  const done = await tx.work_order_close_adjustment.groupBy({
    by: ['work_order_id', 'to_work_order_id', 'item_id'],
    where: {
      kind_code: 'TRANSFER', cancelled_at: null,
      work_order_id: { in: rows.map((row) => row.from_id) }, to_work_order_id: { in: rows.map((row) => row.to_id) },
    },
    _sum: { qty: true },
  });
  const sent = new Map(done.map((row) => [`${row.work_order_id}:${row.to_work_order_id}:${row.item_id}`, row._sum.qty ?? ZERO]));
  return rows
    .sort((a, b) => (a.id < b.id ? -1 : 1))
    .map((row) => ({
      planId: row.id, fromWorkOrderId: row.from_id, toWorkOrderId: row.to_id, itemId: row.item_id, uomId: row.uom_id,
      plannedQty: new Prisma.Decimal(row.planned_qty), transferredQty: sent.get(`${row.from_id}:${row.to_id}:${row.item_id}`) ?? ZERO,
    }));
}
