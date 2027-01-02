import { Prisma } from '@prisma/client';

import { ERROR_CODE, field, one } from '../../common/errors';
import { COUNTED_CONSUMPTION } from '../../core/lot/counted-consumption';
import { INVENTORY_AVAILABLE, LOT_JUDGED_QUALITIES } from '../../core/picking';
import { PRODUCTION_WAREHOUSE } from '../../core/material-issue/production-warehouse';
import { holdingsOf, issueCandidates, latestWorkOrderIssues } from '../material-return/return-attribution';
import { cancelFilledPickings, lockOpenRequests, openRequestLineFor } from './open-request-fill';
import { AutoIssueDeps, AutoIssueInput, issueBag } from './bag-auto-issue';
import { TRANSFER_INPUT_PATH } from './material-consumption.constants';
import { ADJUSTMENT_KIND, blockedLotReasons, heldQty, inputStateOf, usableQty, returnNotReceived } from '../work-order/close-adjustment/close-adjustment-rules';
import { finalizedWorkOrderIds } from '../work-order/final-close-guard';
import { IssuedLot, loadIssuedLots } from '../work-order/issued-lots';

/**
 * 이 W/O 로 출고되지 않은 자재 봉지의 투입(사용자 결정 2027-01-01) — 생산 창고 봉지는 투입 스캔이 곧 출고다(`bag-auto-issue.ts`).
 * 다른 W/O 로 출고된 봉지는 거절하고 이관을 안내한다. 스캔하지 않은 봉지는 서버가 옮기지 않는다(2026-12-23 의 자동 반납 · 교환을 없앴다).
 * 자재 창고 봉지는 받지 않는다 — 생산 창고로 옮기는 일을 건너뛰면 창고별 재고가 틀어진다.
 */
type Db = Prisma.TransactionClient;
type Bag = { lot_id: bigint; item_id: bigint; uom_id: bigint };

/** 출고할 봉지가 있는 생산 창고와 그 양. */
export interface BagSource { warehouseId: bigint; qty: Prisma.Decimal }

const sumOf = (values: readonly (Prisma.Decimal | null)[]) => values.reduce<Prisma.Decimal>((sum, value) => sum.plus(value ?? 0), new Prisma.Decimal(0));

export const BAG_MESSAGES = {
  heldElsewhere: (workOrderNo: string) =>
    `다른 W/O(${workOrderNo})로 출고된 자재입니다. 이 W/O로 출고된 자재를 스캔하거나, 같은 라인에서 이어 쓰려면 먼저 이관하세요.`,
  PICKED_ONLY: '피킹만 하고 출고하지 않은 자재입니다. PDA에서 출고를 완료한 뒤 다시 스캔하세요.',
  BLOCKED: '투입할 수 없는 상태의 LOT 입니다.',
  PICKED: '다른 출고로 피킹한 자재입니다. 다른 자재를 스캔하세요.',
  NOT_MOVED: '아직 생산 창고로 옮기지 않은 자재입니다. 자재 창고에 이동 처리를 요청하세요.',
  USED_ELSEWHERE: '다른 작업지시에서 이미 쓴 자재입니다. 다른 자재를 스캔하세요.',
  ALL_INPUT: '이미 모두 투입된 자재입니다. 다시 등록하지 않아도 됩니다.',
  PARTLY_INPUT_BY_TRANSFER: '이관할 때 일부가 이미 투입된 자재입니다. 남은 수량만 등록해 주세요.',
  CHANGED: '그사이 이 자재의 상태가 바뀌었습니다. 다시 스캔하세요.',
  EMPTY: '남은 수량이 없는 자재입니다. 다른 자재를 스캔하세요.',
} as const;

const refuse = (message: string, code: string = ERROR_CODE.INVALID) => one(field('lotId', code, message));

/** 안 쓴 봉지 — 투입 · 확인 · 채움 · 폐기 · 퍼지가 없고 창고가 아직 안 받은 현장 반납도 없다. 일부가 창고나 다른 W/O 로 간 봉지도 든다. */
export function isUnusedBag({ tally }: IssuedLot): boolean {
  return inputStateOf(tally) === 'NONE' && usableQty(tally).greaterThan(0)
    && [tally.scrapped, tally.purged ?? new Prisma.Decimal(0), tally.stockReturn, returnNotReceived(tally)].every((qty) => qty.isZero());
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

/** 이 W/O 로 출고된 봉지를 더 가져와야 하면 가져올 곳. 일부가 남은 봉지는 생산 창고로 돌아간 양만 가져온다 — 창고에 없으면 지금처럼 투입만 적는다. */
export async function judgeIssuedBag(db: Db, workOrderId: bigint, bag: Bag, qty: Prisma.Decimal | null): Promise<BagSource | null> {
  const missing = await missingBag(db, workOrderId, bag.lot_id, qty);
  if (missing === 'NONE') return null;
  return missing === 'ALL' ? judgeBagTakeover(db, workOrderId, bag) : productionStockOf(db, workOrderId, bag);
}

/** 가진 봉지로 판정한 투입을 잠근 뒤 다시 본다 — 그사이 이관됐거나 반납돼 가져올 것이 생겼으면 다시 스캔하게 한다. */
export async function assertBagHeld(tx: Db, workOrderId: bigint, bag: Bag, qty: Prisma.Decimal): Promise<void> {
  const missing = await missingBag(tx, workOrderId, bag.lot_id, qty);
  if (missing === 'ALL' || (missing === 'SOME' && (await productionStockOf(tx, workOrderId, bag)) !== null)) throw refuse(BAG_MESSAGES.CHANGED, ERROR_CODE.STATE_LOCKED);
}

/**
 * 이관 때 서버가 이미 투입으로 적은 봉지를 또 투입하는가(사용자 결정 2027-01-01) — 거절된 스캔이 POP 에 남아 있다가 이관 뒤 다시 등록되면 두 번 적힌다.
 * 이관 자동 투입이 살아 있는 봉지만 본다. 그 밖의 투입은 지금처럼 수량을 견주지 않는다(최종 마감 대조가 본다).
 * 수량을 모르는 미리 판정(`qty` null)은 쓸 수 있는 양을 이미 다 투입했을 때만 거절한다.
 */
export async function assertNotInputByTransfer(db: Db, workOrderId: bigint, lotId: bigint, qty: Prisma.Decimal | null): Promise<void> {
  const inputs = await db.material_consumption.findMany({
    where: { work_order_id: workOrderId, lot_id: lotId, ...COUNTED_CONSUMPTION }, select: { input_qty: true, input_path_code: true },
  });
  if (!inputs.some((row) => row.input_path_code === TRANSFER_INPUT_PATH)) return;
  const lot = (await loadIssuedLots(db, workOrderId)).lots.find((row) => row.lotId === lotId);
  const usable = lot === undefined ? new Prisma.Decimal(0) : usableQty(lot.tally);
  const used = sumOf(inputs.map((row) => row.input_qty));
  if (used.greaterThanOrEqualTo(usable)) throw refuse(BAG_MESSAGES.ALL_INPUT);
  if (qty !== null && used.plus(qty).greaterThan(usable)) throw refuse(BAG_MESSAGES.PARTLY_INPUT_BY_TRANSFER);
}

/** 그 봉지를 어디서 가져오나. 받을 수 없으면 까닭을 400 으로 던진다. 생산 창고 재고가 있으면 그쪽이 먼저다 — 봉지가 창고로 돌아온 것이다. */
export async function judgeBagTakeover(db: Db, workOrderId: bigint, bag: Bag): Promise<BagSource> {
  const inProduction = await productionStockOf(db, workOrderId, bag);
  if (inProduction !== null) return inProduction;

  const issue = latestWorkOrderIssues(await issueCandidates(db, [bag.lot_id])).get(bag.lot_id);
  let holderNo: string | null = null;
  for (const { workOrderId: holderId } of issue === undefined ? [] : holdingsOf(issue)) {
    const facts = await loadIssuedLots(db, holderId);
    const lot = facts.lots.find((row) => row.lotId === bag.lot_id);
    if (lot === undefined || usableQty(lot.tally).isZero()) continue;
    // 투입을 스캔하지 않는 공정과 최종 마감된 W/O 는 그 봉지를 썼는지 알 수 없다 — 쓴 것으로 본다.
    const holder = await db.work_order.findUniqueOrThrow({
      where: { work_order_id: holderId }, select: { work_order_no: true, routing_operation: { select: { material_input_managed: true } } },
    });
    const known = holder.routing_operation.material_input_managed && !facts.trackingSystem && !(await finalizedWorkOrderIds(db, [holderId])).has(holderId);
    if (!known || !isUnusedBag(lot)) throw refuse(BAG_MESSAGES.USED_ELSEWHERE);
    holderNo ??= holder.work_order_no;
  }
  if (holderNo !== null) throw refuse(BAG_MESSAGES.heldElsewhere(holderNo));
  const elsewhere = await db.inventory_balance.count({ where: { lot_id: bag.lot_id, on_hand_qty: { gt: 0 } } });
  throw refuse(elsewhere > 0 ? BAG_MESSAGES.NOT_MOVED : BAG_MESSAGES.EMPTY);
}

/** 그 봉지의 생산 창고 재고 — 없으면 null, 있는데 쓸 수 없으면 까닭을 400 으로 던진다. */
async function productionStockOf(db: Db, workOrderId: bigint, bag: Bag): Promise<BagSource | null> {
  const { production_plan: plan } = await db.work_order.findUniqueOrThrow({
    where: { work_order_id: workOrderId }, select: { production_plan: { select: { production_order: { select: { plant_id: true } } } } },
  });
  const stock = await db.inventory_balance.findMany({
    where: { lot_id: bag.lot_id, on_hand_qty: { gt: 0 } }, orderBy: { warehouse_id: 'asc' },
    select: {
      warehouse_id: true, inventory_status_code: true, quality_status_code: true, available_qty: true,
      warehouse: { select: { warehouse_type_code: true, plant_id: true, is_active: true } },
    },
  });
  const inProduction = stock.filter((row) => row.warehouse.warehouse_type_code === PRODUCTION_WAREHOUSE && row.warehouse.is_active
    && row.warehouse.plant_id === plan?.production_order.plant_id && row.inventory_status_code !== 'IN_TRANSIT');
  if (inProduction.length === 0) return null;
  if ((await blockedLotReasons(db, [bag.lot_id])).size > 0) throw refuse(BAG_MESSAGES.BLOCKED);
  const pickable = inProduction.filter((row) => row.inventory_status_code === INVENTORY_AVAILABLE
    && LOT_JUDGED_QUALITIES.includes(row.quality_status_code) && row.available_qty?.greaterThan(0) === true);
  if (pickable.length === 0) {
    // 집은 것이 이 W/O 의 지시서면 다른 자재를 찾을 것이 아니라 출고를 마쳐야 한다.
    const ownPick = await db.picking_line.count({
      where: {
        lot_id: bag.lot_id, picked_qty: { gt: 0 }, picking_order: { status_code: 'REGISTERED' },
        material_issue_request_line: { material_issue_request: { work_order_id: workOrderId } },
      },
    });
    throw refuse(ownPick > 0 ? BAG_MESSAGES.PICKED_ONLY : BAG_MESSAGES.PICKED);
  }
  const warehouseId = pickable[0].warehouse_id;
  return { warehouseId, qty: sumOf(pickable.filter((row) => row.warehouse_id === warehouseId).map((row) => row.available_qty)) };
}

/**
 * 투입 트랜잭션 안 — 봉지를 잠그고 다시 본 뒤 이 W/O 로 출고한다. 봉지 자물쇠가 같은 봉지의 다른 투입(`FOR SHARE`) · 피킹 · 반납 · 이관과 줄을 세운다.
 * 아직 덜 나간 출고 요청이 있으면 그 줄을 채우고, 없으면 요청을 새로 만든다 — 그만큼 더 가져다 쓴 것이다.
 */
export async function takeOverBag(tx: Db, deps: AutoIssueDeps, input: Omit<AutoIssueInput, 'warehouseId'>): Promise<void> {
  const { workOrderId, bag } = input;
  await lockOpenRequests(tx, workOrderId);
  await tx.$queryRaw`SELECT lot_id FROM trace.lot WHERE lot_id = ${bag.lot_id} FOR NO KEY UPDATE`;
  const source = await productionStockOf(tx, workOrderId, bag);
  if (source === null) throw refuse(BAG_MESSAGES.CHANGED, ERROR_CODE.STATE_LOCKED);
  const target = await openRequestLineFor(tx, workOrderId, bag);
  await issueBag(tx, deps, { ...input, warehouseId: source.warehouseId }, target);
  if (target !== null) await cancelFilledPickings(tx, deps.documentState, workOrderId, target.requestId, input.appUserId);
}
