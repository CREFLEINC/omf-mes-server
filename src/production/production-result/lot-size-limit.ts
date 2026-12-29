import { Prisma } from '@prisma/client';

import { ERROR_CODE, field, one } from '../../common/errors';
import { Tx, liveAllocatedQty } from '../../core/lot';

/**
 * LOT 에는 LOT 크기까지만 담는다(사용자 결정 2026-12-29) — 넘는 수량은 새 LOT 에 담는다. 이미 넘긴 LOT 도 줄이는 것은 받는다.
 * ⛔ LOT 을 잠근 «뒤»에 부른다 — 담긴 수량과 크기를 읽은 뒤에 다른 실적이나 크기 바꾸기가 끼지 않게.
 */
export async function assertWithinLotSize(
  tx: Tx, fieldName: 'goodQty' | 'lotAllocations', changes: readonly { lotId: bigint; qty: Prisma.Decimal }[],
): Promise<void> {
  const added = new Map(changes.filter((change) => change.qty.greaterThan(0)).map((change) => [change.lotId, change.qty]));
  if (added.size === 0) return;
  const lotIds = [...added.keys()];
  const lots = await tx.lot.findMany({ where: { lot_id: { in: lotIds } }, select: { lot_id: true, initial_qty: true }, orderBy: { lot_id: 'asc' } });
  const filled = await liveAllocatedQty(tx, lotIds);
  for (const lot of lots) {
    const room = lot.initial_qty.minus(filled.get(lot.lot_id) ?? 0);
    if (added.get(lot.lot_id)?.lessThanOrEqualTo(room)) continue;
    throw one(field(fieldName, ERROR_CODE.RANGE, room.greaterThan(0)
      ? `이 수량을 담으면 LOT 크기를 넘습니다. 더 담을 수 있는 수량은 ${room.toString()}입니다.`
      : '이 LOT 은 다 찼습니다. 더 만든 수량은 새 LOT 에 담아 주세요.'));
  }
}
