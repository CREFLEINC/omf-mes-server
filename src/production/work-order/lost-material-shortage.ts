import { Prisma } from '@prisma/client';

import { regrindOf } from '../../core/bom';
import { ACTIVE_REQUEST_STATUSES, openQty, transferCoverage } from '../../core/material-issue/planned-stock';
import { localDate } from '../../planning/production-plan/plan-window';
import { ZERO, reflectedReturn, usableQty } from './close-adjustment/close-adjustment-rules';
import { expectedConsumption } from './expected-consumption';
import { FinalCloseFacts } from './final-close-load';
import { ACTIVE_RESULT_WHERE } from './work-order-progress';

const PRODUCING = ['RELEASED', 'IN_PROGRESS', 'SUSPENDED'];

/**
 * 받은 자재를 폐기 · 반납 · 퍼지 · 이관 · 투입 전 불량으로 잃어 모자란 양(omf-all-around#542) — 품목(재고 단위)마다. 저장하지 않는다.
 * 출고 요청은 다 나가면 닫혀 이 부족이 어느 요청에도 잡히지 않는다. 지시 수량 소요 − 쓸 수 있는 양 − 열린 요청으로 더 나올 양이고,
 * 잃은 양을 넘지 않는다 — 잃은 것이 없는 W/O(자재 출고를 안 하는 W/O 등)는 부족으로 보지 않는다. 지시 수량을 다 만든 W/O 도 같다.
 */
export async function lostMaterialShortages(db: Prisma.TransactionClient, facts: FinalCloseFacts): Promise<Map<bigint, Prisma.Decimal>> {
  const result = new Map<bigint, Prisma.Decimal>();
  if (facts.trackingSystem || facts.closedAt !== null || !PRODUCING.includes(facts.statusCode)) return result;
  const lots = facts.issuedLots.lots.map(({ itemId, tally }) => ({
    itemId, usable: usableQty(tally),
    lost: reflectedReturn(tally).plus(tally.scrapped).plus(tally.purged ?? ZERO).plus(tally.transferredOut).plus(tally.openDefect ?? ZERO),
  }));
  if (!lots.some((lot) => lot.lost.gt(0))) return result;

  const [{ order_qty: orderQty }, { _sum }] = await Promise.all([
    db.work_order.findUniqueOrThrow({ where: { work_order_id: facts.workOrderId }, select: { order_qty: true } }),
    db.production_result.aggregate({ where: { work_order_id: facts.workOrderId, ...ACTIVE_RESULT_WHERE }, _sum: { good_qty: true } }),
  ]);
  if ((_sum.good_qty ?? ZERO).gte(orderQty)) return result;

  const required = await expectedConsumption(db, {
    bomId: facts.bomId, baseQty: facts.baseQty, workOrderTypeCode: facts.workOrderTypeCode, routingOperationId: facts.routingOperationId,
    producedTotal: orderQty, today: localDate(new Date(), facts.timezone),
  });
  const [regrinds, incoming] = await Promise.all([regrindOf(db, [...required.keys()]), openRequestQty(db, facts.workOrderId)]);
  for (const [itemId, qty] of required) {
    if (qty === null) continue;
    // 재생재는 신재를 대신해 나갔다 — 신재 줄에 함께 센다.
    const own = lots.filter((lot) => lot.itemId === itemId || regrinds.get(lot.itemId) === itemId);
    const lost = own.reduce((sum, lot) => sum.plus(lot.lost), ZERO);
    const usable = own.reduce((sum, lot) => sum.plus(lot.usable), ZERO);
    const shortage = Prisma.Decimal.min(qty.minus(usable).minus(incoming.get(itemId) ?? ZERO), lost);
    if (shortage.gt(0)) result.set(itemId, shortage);
  }
  return result;
}

/** 열린 요청으로 창고에서 더 나올 양 — 받은 이관으로 이미 채워진 몫은 더 나오지 않는다. */
async function openRequestQty(db: Prisma.TransactionClient, workOrderId: bigint): Promise<Map<bigint, Prisma.Decimal>> {
  const [lines, covered] = await Promise.all([
    db.material_issue_request_line.findMany({
      where: { material_issue_request: { work_order_id: workOrderId, status_code: { in: ACTIVE_REQUEST_STATUSES }, closed_at: null } },
      select: { material_issue_request_line_id: true, item_id: true, requested_qty: true, issued_qty: true },
    }),
    transferCoverage(db, [workOrderId], { ignorePlans: true }),
  ]);
  const open = new Map<bigint, Prisma.Decimal>();
  for (const line of lines) {
    const qty = openQty(line.requested_qty, line.issued_qty.plus(covered.get(line.material_issue_request_line_id) ?? ZERO));
    open.set(line.item_id, (open.get(line.item_id) ?? ZERO).plus(qty));
  }
  return open;
}
