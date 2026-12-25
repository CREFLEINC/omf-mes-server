import { Prisma } from '@prisma/client';

import { INSPECTION_HOLD_REASON } from '../../core/lot';
import { ItemShortage, itemShortages } from '../material-readiness/item-shortage';
import { PendingReason, pendingCandidateIds, pendingLotFacts, pendingReasonOf } from './pending-lot-query';

/** 적치 대기이거나 곧 될 LOT — 입하 마감 전 · IQC 판정 전. */
const COMING: readonly (PendingReason | null)[] = [null, 'RECEIVING', 'INSPECTION'];

/**
 * 받았지만 아직 재고가 아닌 양, 품목마다(사용자 결정 2026-12-25). 불량과 풀리지 않은 보류는 쓸 수 없으므로 세지 않는다.
 * IQC 대기는 센다 — 불합격이 나오면 LOT 이 불량이 되어 저절로 빠진다. 검사 대상은 받을 때 수입검사 대기 보류가 저절로 걸리므로
 * 그 보류는 무시한다. IQC 가 «보류»로 끝나도 LOT 은 검사 대기 · 같은 보류 그대로라, 요청이 끝났는지로 가려 뺀다.
 */
export async function receivedNotStocked(
  db: Prisma.TransactionClient, plantId: bigint, itemIds: readonly bigint[],
): Promise<Map<bigint, Prisma.Decimal>> {
  const received = new Map<bigint, Prisma.Decimal>();
  if (itemIds.length === 0) return received;
  const lotIds = await pendingCandidateIds(db, plantId, Prisma.sql`
    l.item_id = ANY(${[...new Set(itemIds)]}::bigint[]) AND l.status_code IN ('NORMAL', 'INSPECTION_PENDING')
    AND (l.inbound_lot_id IS NULL OR il.status_code IN ('RECEIVING', 'RECEIVED'))
    AND NOT EXISTS (SELECT 1 FROM trace.lot_hold h WHERE h.lot_id = l.lot_id AND h.released_at IS NULL AND h.reason_code <> ${INSPECTION_HOLD_REASON})
    AND NOT (l.status_code = 'INSPECTION_PENDING' AND EXISTS (
      SELECT 1 FROM quality.inspection_request r
       WHERE r.inspection_type_code = 'IQC' AND r.status_code = 'COMPLETED' AND (r.inbound_lot_id = l.inbound_lot_id OR r.lot_id = l.lot_id)))`);
  for (const facts of (await pendingLotFacts(db, lotIds, { supplier: false })).values()) {
    if (!COMING.includes(pendingReasonOf(facts, plantId))) continue;
    received.set(facts.itemId, (received.get(facts.itemId) ?? new Prisma.Decimal(0)).plus(facts.receivableQty));
  }
  return received;
}

/** 라벨 발행 · 입하 목록의 모자란 양 — 이미 받은 자재를 다시 급하다고 보이지 않게 받은 양을 뺀다. */
export async function shortagesAfterReceived(
  db: Prisma.TransactionClient, plantId: bigint, itemIds: readonly bigint[],
): Promise<Map<bigint, ItemShortage>> {
  return itemShortages(db, plantId, itemIds, await receivedNotStocked(db, plantId, itemIds));
}
