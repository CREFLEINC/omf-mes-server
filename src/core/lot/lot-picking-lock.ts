import { Prisma } from '@prisma/client';

const LOT_NORMAL = 'NORMAL';

/**
 * LOT 을 잔액보다 먼저 `FOR KEY SHARE` 로 잠그고 지금 상태를 읽는다 — 보류·판정 쓰기는 `lockLotsWithin`(FOR UPDATE)을 지나므로
 * 이 트랜잭션이 끝날 때까지 기다리고, 이미 걸린 보류는 잠근 뒤 읽는 보류·상태에 보인다. 잠금 순서는 저장소 규칙(LOT → 잔액).
 * ⛔ 한 문장에 lot_id 오름차순 — LOT 을 하나씩 잠그면 여러 LOT 을 한 번에 잡는 보류와 교착한다.
 */
export async function lockLots(tx: Prisma.TransactionClient, lotIds: bigint[]): Promise<{ lot_id: bigint; item_id: bigint; status_code: string }[]> {
  if (lotIds.length === 0) return [];
  return tx.$queryRaw`
    SELECT lot_id, item_id, status_code FROM trace.lot
     WHERE lot_id = ANY(${[...new Set(lotIds)]}::bigint[])
     ORDER BY lot_id
       FOR KEY SHARE`;
}

/** 피킹할 수 없는 LOT 의 사유 — LOT 판정·미해제 보류. 둘 다 아니면 null(행 조건은 호출자가 본다). */
export async function lotBlockReason(tx: Prisma.TransactionClient, lot: { lot_id: bigint; status_code: string }): Promise<string | null> {
  if ((await tx.lot_hold.count({ where: { lot_id: lot.lot_id, released_at: null } })) > 0) return 'HELD';
  if (lot.status_code === LOT_NORMAL) return null;
  return lot.status_code === 'INSPECTION_PENDING' ? 'PENDING' : lot.status_code;
}
