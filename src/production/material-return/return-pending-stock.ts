import { Prisma } from '@prisma/client';

import { pairKey } from '../../core/material-issue/planned-stock';
import { blockedLotReasons } from '../work-order/close-adjustment/close-adjustment-rules';
import { finalizedWorkOrderIds } from '../work-order/final-close-guard';
import { fieldReturnPending, holdingCaps, holdingsOf, issueCandidates, latestWorkOrderIssues } from './return-attribution';

const ZERO = new Prisma.Decimal(0);

/**
 * (생산 창고, 품목)마다 반납 입고 대기 — 현장에서 반납했지만 창고가 아직 입고하지 않은 양(omf-all-around#539).
 * 창고는 그 LOT 을 내보낸 창고다. 보여 주기만 한다 — 부족 · 요청 수량 · 자동 요청은 이 값을 쓰지 않는다(사용자 결정 2026-12-29).
 * 보류 · 불량 · 검사 대기 LOT 은 돌아와도 바로 쓸 수 없어 세지 않는다. 대기가 없는 쌍은 싣지 않는다.
 */
export async function returnPendingStock(
  db: Prisma.TransactionClient, warehouseIds: readonly bigint[], itemIds: readonly bigint[],
): Promise<Map<string, Prisma.Decimal>> {
  const result = new Map<string, Prisma.Decimal>();
  if (warehouseIds.length === 0 || itemIds.length === 0) return result;
  const rows = await db.$queryRaw<{ lot_id: bigint; item_id: bigint }[]>`
    SELECT DISTINCT l.lot_id, l.item_id FROM production.work_order_close_adjustment f JOIN trace.lot l ON l.lot_id = f.lot_id
     WHERE f.kind_code = 'FIELD_RETURN' AND f.cancelled_at IS NULL AND l.item_id = ANY(${[...new Set(itemIds)]}::bigint[])`;
  if (rows.length === 0) return result;
  const wanted = new Set(warehouseIds);
  const itemOf = new Map(rows.map((row) => [row.lot_id, row.item_id]));
  const issues = [...latestWorkOrderIssues(await issueCandidates(db, [...itemOf.keys()])).values()]
    .filter((issue) => wanted.has(issue.sourceWarehouseId) && fieldReturnPending(issue).gt(0));
  const [blocked, finalized] = await Promise.all([
    blockedLotReasons(db, issues.map((issue) => issue.lotId)),
    finalizedWorkOrderIds(db, [...new Set(issues.flatMap((issue) => holdingsOf(issue).map((held) => held.workOrderId)))]),
  ]);
  for (const issue of issues) {
    if (blocked.has(issue.lotId)) continue;
    // 최종 마감한 W/O 의 반납 입고는 귀속 없음으로 남는다 — 그 W/O 가 떠안은 양(absorbed)도 받은 것으로 뺀다.
    const qty = holdingCaps(issue, holdingsOf(issue), finalized).reduce((sum, { holding, cap, absorbed }) => {
      const pending = fieldReturnPending(issue, holding.workOrderId).minus(absorbed);
      return sum.plus(Prisma.Decimal.max(Prisma.Decimal.min(pending, cap), ZERO));
    }, ZERO);
    if (qty.lte(0)) continue;
    const key = pairKey(issue.sourceWarehouseId, itemOf.get(issue.lotId) as bigint);
    result.set(key, (result.get(key) ?? ZERO).plus(qty));
  }
  return result;
}
