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

/** 보내는 W/O 의 이관 예정 자물쇠 — 예정 잡기·닫기가 한 줄로 선다. 같은 트랜잭션에서 다시 잡아도 된다. */
export async function lockSenderPlans(tx: Prisma.TransactionClient, fromWorkOrderId: bigint): Promise<void> {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`wotp:${fromWorkOrderId}`}, 0))::text`;
}

/**
 * 살아 있는 이관 예정을 닫는다(C안 · 사용자 결정 2026-12-10) — 닫은 뒤로는 받는 W/O 의 충당에 실제 이관만 남는다.
 * `from` 이면 그 W/O 에서 나가는 예정(`itemIds` 를 주면 그 품목만), `to` 면 그 W/O 로 들어오는 예정이다. 이 호출이 닫은 것만 돌려준다 — 이미 닫힌 예정은
 * 건드리지 않아 두 번 불러도 한 번만 닫힌다. 받는 W/O 작업 시작(`RECEIVER_STARTED`)은 앞 W/O 가 진행·중단이면 닫지 않는다 — 아직 쓰는
 * 자재라 창고에서 또 집으면 두 번 나간다. 앞 W/O 의 [마침]·취소·최종 마감이 그때 닫는다(사용자 결정 2026-12-22). 모자란 양의 피킹 다시는 채번이 트랜잭션 밖이라 부르는 쪽이 커밋 뒤에 한다.
 */
export async function settleCarryover(
  tx: Prisma.TransactionClient,
  scope: { from: bigint; itemIds?: readonly bigint[] } | { to: bigint },
  reason: SettleReason,
  actor: { appUserId: number | null; workerId: bigint | null },
): Promise<SettledPlan[]> {
  const byScope = 'from' in scope
    ? Prisma.sql`from_work_order_id = ${scope.from}`
    : Prisma.sql`to_work_order_id = ${scope.to}`;
  const byItem = 'from' in scope && scope.itemIds !== undefined ? Prisma.sql`AND item_id = ANY(${[...scope.itemIds]}::bigint[])` : Prisma.empty;
  const senderDone = reason === 'RECEIVER_STARTED'
    ? Prisma.sql`AND NOT EXISTS (SELECT 1 FROM production.work_order s WHERE s.work_order_id = from_work_order_id AND s.status_code IN ('IN_PROGRESS', 'SUSPENDED'))`
    : Prisma.empty;
  // 같은 보내는 W/O 의 예정 잡기(`planCarryover`)와 줄을 세운다 — 닫는 사이에 새 예정이 살아 있는 채로 남지 않게.
  if ('from' in scope) await lockSenderPlans(tx, scope.from);
  const rows = await tx.$queryRaw<{ id: bigint; from_id: bigint; to_id: bigint; item_id: bigint; uom_id: bigint; planned_qty: Prisma.Decimal }[]>`
    UPDATE production.work_order_transfer_plan
       SET status_code = 'SETTLED', settled_at = clock_timestamp(), settle_reason_code = ${reason},
           settled_by = CAST(${actor.appUserId} AS bigint), settled_worker_id = CAST(${actor.workerId} AS bigint)
     WHERE status_code = 'PLANNED' AND ${byScope} ${byItem} ${senderDone}
    RETURNING work_order_transfer_plan_id AS id, from_work_order_id AS from_id, to_work_order_id AS to_id, item_id, uom_id, planned_qty`;
  if (rows.length === 0) return [];
  const done = await tx.work_order_close_adjustment.groupBy({
    by: ['work_order_id', 'to_work_order_id', 'item_id'],
    where: {
      kind_code: 'TRANSFER', cancelled_at: null, auto_consumption_id: null,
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

/**
 * 작업 시작 취소 — 그 시작(`since` 뒤)이 닫은 들어오는 예정을 다시 살린다(사용자 결정 2026-12-22). 되살린 예정 id 를 돌려준다.
 * 살리지 않는 것: 앞 W/O 가 그사이 마감·취소됐다 · 닫은 뒤 그 품목을 창고에서 집었다(살리면 두 번 받는다) · 그 품목에 새 예정이 생겼다.
 */
export async function reopenCarryover(tx: Prisma.TransactionClient, toWorkOrderId: bigint, since: Date): Promise<bigint[]> {
  const closed = await tx.$queryRaw<{ id: bigint; from_id: bigint }[]>`
    SELECT work_order_transfer_plan_id AS id, from_work_order_id AS from_id FROM production.work_order_transfer_plan
     WHERE to_work_order_id = ${toWorkOrderId} AND status_code = 'SETTLED' AND settle_reason_code = 'RECEIVER_STARTED' AND settled_at >= ${since}`;
  if (closed.length === 0) return [];
  // 앞 W/O 의 마감·취소, 예정 잡기(`planCarryover`)와 줄을 세운다 — 같은 차례(W/O → 예정 자물쇠)다. 판정은 잠근 «뒤»의 새 문장이 읽는다.
  const senders = [...new Set(closed.map((row) => row.from_id))].sort((a, b) => (a < b ? -1 : 1));
  await tx.$queryRaw`SELECT 1 FROM production.work_order WHERE work_order_id = ANY(${senders}::bigint[]) ORDER BY work_order_id FOR SHARE`;
  for (const from of senders) await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`wotp:${from}`}, 0))::text`;
  const rows = await tx.$queryRaw<{ id: bigint }[]>`
    UPDATE production.work_order_transfer_plan t
       SET status_code = 'PLANNED', settled_at = NULL, settle_reason_code = NULL, settled_by = NULL, settled_worker_id = NULL
     WHERE t.work_order_transfer_plan_id = ANY(${closed.map((row) => row.id)}::bigint[])
       AND EXISTS (SELECT 1 FROM production.work_order s WHERE s.work_order_id = t.from_work_order_id AND s.status_code IN ('RELEASED', 'IN_PROGRESS', 'SUSPENDED'))
       AND NOT EXISTS (SELECT 1 FROM production.work_order_transfer_plan live WHERE live.status_code = 'PLANNED' AND live.item_id = t.item_id
             AND (live.from_work_order_id = t.from_work_order_id OR live.to_work_order_id = t.to_work_order_id))
       AND NOT EXISTS (SELECT 1 FROM logistics.material_issue_request q
             JOIN logistics.picking_order o ON o.source_document_type_code = 'MATERIAL_ISSUE_REQUEST' AND o.source_document_id = q.material_issue_request_id AND o.status_code <> 'CANCELLED'
             JOIN logistics.picking_line l ON l.picking_order_id = o.picking_order_id
            WHERE q.work_order_id = t.to_work_order_id AND l.item_id = t.item_id AND l.picked_qty > 0 AND l.created_at >= t.settled_at)
    RETURNING t.work_order_transfer_plan_id AS id`;
  return rows.map((row) => row.id);
}
