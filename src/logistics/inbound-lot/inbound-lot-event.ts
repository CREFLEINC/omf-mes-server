import { Prisma } from '@prisma/client';

import type { InboundLotActor } from '../../core/lot';

/** 입하 LOT 이력(`trace.inbound_lot_event` · `INBOUND_LOT_EVENT_TYPE`). 행위자가 둘 다 비면 시스템이다. */
export type InboundLotEventCode =
  | 'CREATED_BY_RECEIVE' | 'LOTS_REGISTERED' | 'LOTS_UNREGISTERED' | 'SUPPLIER_LOT_SET' | 'VOIDED'
  | 'RECEIPT_CLOSED' | 'RECEIPT_REOPENED' | 'SPLIT' | 'ALLOCATION_EDITED' | 'RECEIPT_FINALIZED'
  | 'RETURN_RELEASED' | 'RETURN_RESTORED' | 'REPLACEMENT_EDITED' | 'UNALLOCATED_CONFIRMED';

/**
 * `LOTS_REGISTERED.summary.lots[]` 한 줄. 해제가 `batchId` 로 원천 묶음을 되돌리고, 상세가 `fromSupplierLabel`·등록 시각을
 * 여기서 읽는다 — 받기가 원천을 입하 줄로 바꾸면 묶음을 되짚을 칸이 LOT 에 남지 않기 때문이다.
 */
export interface RegisteredLotSummary {
  lotId: string;
  lotNo: string;
  lotQty: string;
  batchId: string | null;
  fromSupplierLabel: boolean;
}

export async function recordInboundLotEvent(
  tx: Prisma.TransactionClient,
  inboundLotId: bigint,
  eventTypeCode: InboundLotEventCode,
  actor: InboundLotActor | null,
  summary: Prisma.InputJsonObject,
  at: Date,
  reason: string | null = null,
): Promise<void> {
  await tx.inbound_lot_event.create({
    data: {
      inbound_lot_id: inboundLotId,
      event_type_code: eventTypeCode,
      summary,
      occurred_at: at,
      reason,
      actor_user_id: actor?.appUserId === undefined ? null : BigInt(actor.appUserId),
      actor_worker_id: actor?.workerId ?? null,
    },
  });
}

/** 한 사람이 한 번에 한 같은 일 — 입하 LOT 마다 한 줄. */
export async function recordInboundLotEvents(
  tx: Prisma.TransactionClient,
  eventTypeCode: InboundLotEventCode,
  actor: InboundLotActor | null,
  events: readonly { inboundLotId: bigint; summary: Prisma.InputJsonObject }[],
  at: Date,
): Promise<void> {
  const rows = events.map((event) => ({ inbound_lot_id: String(event.inboundLotId), summary: event.summary }));
  await tx.$executeRaw`
    INSERT INTO trace.inbound_lot_event (inbound_lot_id, event_type_code, summary, occurred_at, actor_user_id, actor_worker_id)
    SELECT r.inbound_lot_id, ${eventTypeCode}, r.summary, ${at}::timestamptz,
           ${actor?.appUserId === undefined ? null : BigInt(actor.appUserId)}::bigint, ${actor?.workerId ?? null}::bigint
      FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS r(inbound_lot_id bigint, summary jsonb)`;
}

type LastRegistration = RegisteredLotSummary & { at: Date };

/** 이 입하 LOT 의 받기 이벤트들에서 LOT 마다 «마지막» 등록 줄과 그 시각. */
export async function lastRegistrations(
  db: Pick<Prisma.TransactionClient, 'inbound_lot_event'>,
  inboundLotId: bigint,
): Promise<Map<string, LastRegistration>> {
  return (await lastRegistrationsOf(db, [inboundLotId])).get(inboundLotId) ?? new Map();
}

/** 입하 LOT 마다 따로 모은다 — 분리로 옮겨 온 LOT 은 옛 입하 LOT 의 등록 줄을 자기 것으로 읽지 않는다. */
export async function lastRegistrationsOf(
  db: Pick<Prisma.TransactionClient, 'inbound_lot_event'>,
  inboundLotIds: readonly bigint[],
): Promise<Map<bigint, Map<string, LastRegistration>>> {
  const events = await db.inbound_lot_event.findMany({
    where: { inbound_lot_id: { in: [...inboundLotIds] }, event_type_code: 'LOTS_REGISTERED' },
    select: { inbound_lot_id: true, summary: true, occurred_at: true },
    orderBy: [{ occurred_at: 'asc' }, { inbound_lot_event_id: 'asc' }],
  });
  const byInboundLot = new Map<bigint, Map<string, LastRegistration>>();
  for (const event of events) {
    const byLot = byInboundLot.get(event.inbound_lot_id) ?? new Map<string, LastRegistration>();
    byInboundLot.set(event.inbound_lot_id, byLot);
    const lots = (event.summary as { lots?: RegisteredLotSummary[] } | null)?.lots ?? [];
    for (const lot of lots) byLot.set(lot.lotId, { ...lot, at: event.occurred_at });
  }
  return byInboundLot;
}
