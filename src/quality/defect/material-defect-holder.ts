import { Prisma } from '@prisma/client';

import { holdingsOf, issueCandidates, latestWorkOrderIssues } from '../../production/material-return/return-attribution';
import { inputStateOf, remainingQty } from '../../production/work-order/close-adjustment/close-adjustment-rules';
import { finalizedWorkOrderIds } from '../../production/work-order/final-close-guard';
import { loadIssuedLots } from '../../production/work-order/issued-lots';

/** 투입하지 않은 LOT 을 가진 W/O — 자재 불량이 붙을 곳. `since` 는 받은 시각이다. */
export interface UnusedHolder { workOrderId: bigint; processId: bigint; uomId: bigint; since: Date }

/**
 * 그 LOT 을 받아 두고 아직 투입하지 않은 W/O 가운데 가장 늦게 받은 것(omf-all-around#540) — 출고로 받았든 이관으로 받았든 같다. 없으면 `null`.
 * 취소 · 최종 마감 · 추적 시스템 연동 W/O 는 뺀다. 투입을 스캔하지 않는 공정은 시작하면 썼는지 알 수 없어 시작 전에만 투입 전으로 본다.
 */
export async function unusedHolderOf(db: Prisma.TransactionClient, lotId: bigint): Promise<UnusedHolder | null> {
  const issue = latestWorkOrderIssues(await issueCandidates(db, [lotId])).get(lotId);
  if (issue === undefined) return null;
  const holdings = holdingsOf(issue).sort((a, b) => b.since.getTime() - a.since.getTime());
  const finalized = await finalizedWorkOrderIds(db, holdings.map((row) => row.workOrderId));
  for (const { workOrderId, since } of holdings) {
    if (finalized.has(workOrderId)) continue;
    const facts = await loadIssuedLots(db, workOrderId);
    const lot = facts.lots.find((row) => row.lotId === lotId);
    if (facts.trackingSystem || lot === undefined || inputStateOf(lot.tally) !== 'NONE' || remainingQty(lot.tally).isZero()) continue;
    const order = await db.work_order.findUniqueOrThrow({
      where: { work_order_id: workOrderId },
      select: { status_code: true, routing_operation: { select: { process_id: true } }, _count: { select: { work_session: true } } },
    });
    if (order.status_code === 'CANCELLED' || (!facts.inputScan && order._count.work_session > 0)) continue;
    return { workOrderId, processId: order.routing_operation.process_id, uomId: lot.uomId, since };
  }
  return null;
}
