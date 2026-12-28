import { LotHoldService } from './lot-hold.service';
import { Tx } from './lot-registry.service';

/**
 * C14 — PQC 불합격 수가 합격판정개수를 넘었는가. 불합격·보류 확정이 이때 W/O 생산LOT 전체를 검사 대기로 돌린다.
 * 합격 확정은 넘었어도 사유를 받은 것이라 보지 않는다(omf-all-around#533). 기준값이 비면 넘지 않은 것이다.
 */
export function pqcAcceptanceExceeded(rejectedQty: number, acceptanceNumber: number | null | undefined): boolean {
  return acceptanceNumber !== null && acceptanceNumber !== undefined && rejectedQty > acceptanceNumber;
}

/**
 * 정상으로 올려도 되는 LOT — **다른 열린 보류가 없는** 것만(IQC 확정·생략 실행의 `openAfter > 0` 규율과 같다).
 * ⭐⭐ R-5 — 보류 재계수는 LOT 잠금 «안»이어야 한다. 잠근 뒤 센다.
 */
export async function lotsFreeOfOpenHolds(
  tx: Tx,
  holds: LotHoldService,
  lotIds: bigint[],
): Promise<bigint[]> {
  if (lotIds.length === 0) return [];
  await holds.lockLotsWithin(tx, lotIds);
  const open = await tx.lot_hold.findMany({
    where: { lot_id: { in: lotIds }, released_at: null },
    select: { lot_id: true },
  });
  const held = new Set(open.map((row) => row.lot_id));
  return lotIds.filter((lotId) => !held.has(lotId));
}
