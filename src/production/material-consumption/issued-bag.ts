import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, field, one } from '../../common/errors';
import { COUNTED_CONSUMPTION } from '../../core/lot/counted-consumption';
import { PRODUCTION_WAREHOUSE } from '../../core/material-issue/production-warehouse';
import { INVENTORY_AVAILABLE, LOT_JUDGED_QUALITIES } from '../../core/picking';
import { holdingsOf, issueCandidates, latestWorkOrderIssues } from '../material-return/return-attribution';
import { ADJUSTMENT_KIND, blockedLotReasons, heldQty, inputStateOf, returnNotReceived, usableQty } from '../work-order/close-adjustment/close-adjustment-rules';
import { finalizedWorkOrderIds } from '../work-order/final-close-guard';
import { IssuedLot, loadIssuedLots } from '../work-order/issued-lots';

/**
 * 이 W/O 로 출고됐거나 사람이 이관해 준 자재만 투입한다(사용자 결정 2027-01-01 — 2026-12-23 의 자동 출고 · 반납 · 교환을 뒤집었다).
 * 출고할 LOT 을 미리 정하지는 않는다. 거절 문구는 그 자재가 지금 있는 곳에 따라 작업자가 할 일을 알린다.
 */
type Db = Prisma.TransactionClient;
type Bag = { lot_id: bigint; item_id: bigint };

export const BAG_MESSAGES = {
  NOT_ISSUED: '이 W/O로 출고되지 않은 자재입니다. PDA에서 출고한 뒤 다시 스캔하세요.',
  PICKED_ONLY: '피킹만 하고 출고하지 않은 자재입니다. PDA에서 출고를 완료한 뒤 다시 스캔하세요.',
  OVER_ISSUED: '출고한 양보다 많이 투입했습니다. 모자란 양을 PDA에서 출고하세요.',
  heldElsewhere: (workOrderNo: string) =>
    `다른 W/O(${workOrderNo})로 출고된 자재입니다. 이 W/O로 출고된 자재를 스캔하거나, 같은 라인에서 이어 쓰려면 먼저 이관하세요.`,
  BLOCKED: '투입할 수 없는 상태의 LOT 입니다.',
  PICKED: '다른 출고로 피킹한 자재입니다. 다른 자재를 스캔하세요.',
  NOT_MOVED: '아직 생산 창고로 옮기지 않은 자재입니다. 자재 창고에 이동 처리를 요청하세요.',
  USED_ELSEWHERE: '다른 작업지시에서 이미 쓴 자재입니다. 다른 자재를 스캔하세요.',
  EMPTY: '남은 수량이 없는 자재입니다. 다른 자재를 스캔하세요.',
} as const;

const refusal = (message: string): ContractException => one(field('lotId', ERROR_CODE.INVALID, message));

/** 안 쓴 봉지 — 투입 · 확인 · 채움 · 폐기 · 퍼지가 없고 창고가 아직 안 받은 현장 반납도 없다. 일부가 창고나 다른 W/O 로 간 봉지도 든다. */
export function isUnusedBag({ tally }: IssuedLot): boolean {
  return inputStateOf(tally) === 'NONE' && usableQty(tally).greaterThan(0)
    && [tally.scrapped, tally.purged ?? new Prisma.Decimal(0), tally.stockReturn, returnNotReceived(tally)].every((qty) => qty.isZero());
}

/**
 * 이 W/O 가 그 봉지를 이번 투입만큼 가지고 있지 않으면 까닭을 400 으로 던진다. 미리 판정은 수량을 몰라 `qty` 가 null 이다.
 * 등록은 봉지를 잠근 뒤 한 번 더 부른다 — 판정과 저장 사이에 반납 · 이관됐을 수 있다.
 * 일부를 반납해 모자라도 생산 창고에 그 봉지가 없으면 받는다 — 더 출고할 것이 없어 투입만 적는다.
 */
export async function assertBagHeld(db: Db, workOrderId: bigint, bag: Bag, qty: Prisma.Decimal | null): Promise<void> {
  const missing = await missingBag(db, workOrderId, bag.lot_id, qty);
  if (missing === 'ALL') throw await unheldReason(db, workOrderId, bag);
  const short = missing === 'SOME' ? await inProductionReason(db, workOrderId, bag, BAG_MESSAGES.OVER_ISSUED) : null;
  if (short !== null) throw short;
}

/**
 * 이 W/O 로 출고된 봉지가 그 투입에 모자란가 — 이관이나 창고 반납으로 다 떠났으면 `ALL`, 일부가 남았지만 이번 투입까지 덮지 못하면 `SOME`.
 * 투입한 양은 남은 양을 먼저 썼다고 본다. 수량을 모르는 미리 판정(`qty` null)은 남은 양을 이미 다 투입했을 때만 모자란 것으로 본다.
 */
async function missingBag(db: Db, workOrderId: bigint, lotId: bigint, qty: Prisma.Decimal | null): Promise<'NONE' | 'SOME' | 'ALL'> {
  const [handedOver, returned] = await Promise.all([
    db.work_order_close_adjustment.count({
      where: { work_order_id: workOrderId, lot_id: lotId, kind_code: ADJUSTMENT_KIND.TRANSFER, cancelled_at: null },
    }),
    db.material_return_line.count({ where: { work_order_id: workOrderId, lot_id: lotId, material_return: { status_code: 'RECEIVED' } } }),
  ]);
  if (handedOver === 0 && returned === 0) return 'NONE';
  const lot = (await loadIssuedLots(db, workOrderId)).lots.find((row) => row.lotId === lotId);
  const left = lot === undefined ? new Prisma.Decimal(0) : heldQty(lot.tally).minus(lot.tally.warehouseReturn);
  if (left.lessThanOrEqualTo(0)) return 'ALL';
  const { _sum } = await db.material_consumption.aggregate({
    where: { work_order_id: workOrderId, lot_id: lotId, ...COUNTED_CONSUMPTION }, _sum: { input_qty: true },
  });
  const used = new Prisma.Decimal(_sum.input_qty ?? 0);
  return (qty === null ? used.greaterThanOrEqualTo(left) : used.plus(qty).greaterThan(left)) ? 'SOME' : 'NONE';
}

/** 이 W/O 가 갖지 않은 봉지를 거절하는 까닭. 생산 창고 재고를 먼저 본다 — 반납돼 창고로 돌아온 봉지는 전에 가졌던 W/O 가 아니라 창고의 것이다. */
export async function unheldReason(db: Db, workOrderId: bigint, bag: Bag): Promise<ContractException> {
  const inProduction = await inProductionReason(db, workOrderId, bag, BAG_MESSAGES.NOT_ISSUED);
  if (inProduction !== null) return inProduction;

  const issue = latestWorkOrderIssues(await issueCandidates(db, [bag.lot_id])).get(bag.lot_id);
  let holderNo: string | null = null;
  for (const { workOrderId: holderId } of issue === undefined ? [] : holdingsOf(issue)) {
    const facts = await loadIssuedLots(db, holderId);
    const lot = facts.lots.find((row) => row.lotId === bag.lot_id);
    if (lot === undefined || usableQty(lot.tally).isZero()) continue;
    const holder = await db.work_order.findUniqueOrThrow({
      where: { work_order_id: holderId }, select: { work_order_no: true, routing_operation: { select: { material_input_managed: true } } },
    });
    // 투입을 스캔하지 않는 공정과 최종 마감된 W/O 는 그 봉지를 썼는지 알 수 없다 — 쓴 것으로 본다.
    const known = holder.routing_operation.material_input_managed && !facts.trackingSystem && !(await finalizedWorkOrderIds(db, [holderId])).has(holderId);
    if (!known || !isUnusedBag(lot)) return refusal(BAG_MESSAGES.USED_ELSEWHERE);
    holderNo ??= holder.work_order_no;
  }
  if (holderNo !== null) return refusal(BAG_MESSAGES.heldElsewhere(holderNo));
  const elsewhere = await db.inventory_balance.count({ where: { lot_id: bag.lot_id, on_hand_qty: { gt: 0 } } });
  return refusal(elsewhere > 0 ? BAG_MESSAGES.NOT_MOVED : BAG_MESSAGES.EMPTY);
}

/** 그 봉지가 같은 공장 생산 창고에 있으면 거절하는 까닭 — 출고할 수 있으면 `issuable`. 없으면 null. */
async function inProductionReason(db: Db, workOrderId: bigint, bag: Bag, issuable: string): Promise<ContractException | null> {
  const { production_plan: plan } = await db.work_order.findUniqueOrThrow({
    where: { work_order_id: workOrderId }, select: { production_plan: { select: { production_order: { select: { plant_id: true } } } } },
  });
  const stock = (await db.inventory_balance.findMany({
    where: {
      lot_id: bag.lot_id, on_hand_qty: { gt: 0 },
      warehouse: { warehouse_type_code: PRODUCTION_WAREHOUSE, is_active: true, plant_id: plan?.production_order.plant_id ?? 0n },
    },
    select: { inventory_status_code: true, quality_status_code: true, available_qty: true },
  })).filter((row) => row.inventory_status_code !== 'IN_TRANSIT');
  if (stock.length === 0) return null;
  if ((await blockedLotReasons(db, [bag.lot_id])).size > 0) return refusal(BAG_MESSAGES.BLOCKED);
  const pickable = stock.some((row) => row.inventory_status_code === INVENTORY_AVAILABLE
    && LOT_JUDGED_QUALITIES.includes(row.quality_status_code) && row.available_qty?.greaterThan(0) === true);
  if (pickable) return refusal(issuable);
  // 집은 것이 이 W/O 의 지시서면 다른 자재를 찾을 것이 아니라 출고를 마쳐야 한다.
  const ownPick = await db.picking_line.count({
    where: {
      lot_id: bag.lot_id, picked_qty: { gt: 0 }, picking_order: { status_code: 'REGISTERED' },
      material_issue_request_line: { material_issue_request: { work_order_id: workOrderId } },
    },
  });
  return refusal(ownPick > 0 ? BAG_MESSAGES.PICKED_ONLY : BAG_MESSAGES.PICKED);
}
