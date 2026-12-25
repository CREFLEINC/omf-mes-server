import { Prisma } from '@prisma/client';

import { ERROR_CODE, field, one } from '../../common/errors';
import { COUNTED_CONSUMPTION } from '../../core/lot/counted-consumption';
import { INVENTORY_AVAILABLE, LOT_JUDGED_QUALITIES } from '../../core/picking';
import { PRODUCTION_WAREHOUSE } from '../../core/material-issue/production-warehouse';
import { holdingsOf, issueCandidates, latestWorkOrderIssues } from '../material-return/return-attribution';
import { cancelFilledPickings, lockOpenRequests, openRequestLineFor } from './open-request-fill';
import { AutoIssueDeps, AutoIssueNumbers, issueBag, returnSpares } from './bag-auto-issue';
import { ADJUSTMENT_KIND, blockedLotReasons, heldQty, inputStateOf, remainingQty, returnNotReceived } from '../work-order/close-adjustment/close-adjustment-rules';
import { repickWorkOrderRequests } from '../work-order/close-adjustment/close-adjustment-transfer';
import { finalizedWorkOrderIds } from '../work-order/final-close-guard';
import { IssuedLot, loadIssuedLots } from '../work-order/issued-lots';

/**
 * 이 W/O 로 출고되지 않은 자재 봉지의 투입(사용자 결정 2026-12-23) — 봉지 번호로 막지 않는다.
 * - 생산 창고에서 PDA 출고 없이 가져온 봉지: 그 자리에서 출고하고 안 쓴 봉지를 그만큼 되돌린다(`bag-auto-issue.ts`).
 * - 다른 W/O 로 출고됐지만 안 쓴 봉지: 안 쓴 봉지와 서로 이관한다. 재고는 움직이지 않는다.
 * 자재 창고 봉지는 받지 않는다 — 생산 창고로 옮기는 일을 건너뛰면 창고별 재고가 틀어진다.
 */
type Db = Prisma.TransactionClient;
type Bag = { lot_id: bigint; item_id: bigint; uom_id: bigint };

/** 봉지를 내놓을 W/O 와 그 양. 보통 하나다 — 사람이 봉지 일부를 넘겼을 때만 둘이다. */
export type BagHolder = { workOrderId: bigint; qty: Prisma.Decimal };

/** 봉지가 있는 곳 — 생산 창고면 `warehouseId`, 다른 W/O 면 `holders`. `qty` 는 이 W/O 로 가져올 양이다. */
export interface BagSource { warehouseId: bigint | null; holders: BagHolder[]; qty: Prisma.Decimal }

const sumOf = (values: readonly (Prisma.Decimal | null)[]) => values.reduce<Prisma.Decimal>((sum, value) => sum.plus(value ?? 0), new Prisma.Decimal(0));

export const BAG_MESSAGES = {
  BLOCKED: '투입할 수 없는 상태의 LOT 입니다.',
  PICKED: '다른 출고로 피킹한 자재입니다. 다른 자재를 스캔하세요.',
  NOT_MOVED: '아직 생산 창고로 옮기지 않은 자재입니다. 자재 창고에 이동 처리를 요청하세요.',
  USED_ELSEWHERE: '다른 작업지시에서 이미 쓴 자재입니다. 다른 자재를 스캔하세요.',
  CHANGED: '그사이 이 자재의 상태가 바뀌었습니다. 다시 스캔하세요.',
  EMPTY: '남은 수량이 없는 자재입니다. 다른 자재를 스캔하세요.',
} as const;
const SWAP_REASON = '투입 스캔으로 자동 교환';

const refuse = (message: string, code: string = ERROR_CODE.INVALID) => one(field('lotId', code, message));

/** 안 쓴 봉지 — 투입 · 확인 · 채움 · 폐기 · 퍼지가 없고 창고가 아직 안 받은 현장 반납도 없다. 일부가 창고나 다른 W/O 로 간 봉지도 든다. */
export function isUnusedBag({ tally }: IssuedLot): boolean {
  return inputStateOf(tally) === 'NONE' && remainingQty(tally).greaterThan(0)
    && [tally.scrapped, tally.purged ?? new Prisma.Decimal(0), tally.stockReturn, returnNotReceived(tally)].every((qty) => qty.isZero());
}

/**
 * 이 W/O 로 출고된 봉지가 그 투입에 모자란가 — 이관(사람 · 자동 교환)이나 창고 반납으로 다 떠났으면 `ALL`, 일부가 남았지만 이번 투입까지 덮지 못하면 `SOME`.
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

/** 가진 봉지로 판정한 투입을 잠근 뒤 다시 본다 — 그사이 바꿔 갔거나 반납돼 가져올 것이 생겼으면 다시 스캔하게 한다. */
export async function assertBagHeld(tx: Db, workOrderId: bigint, bag: Bag, qty: Prisma.Decimal): Promise<void> {
  const missing = await missingBag(tx, workOrderId, bag.lot_id, qty);
  if (missing === 'ALL' || (missing === 'SOME' && (await productionStockOf(tx, workOrderId, bag)) !== null)) throw refuse(BAG_MESSAGES.CHANGED, ERROR_CODE.STATE_LOCKED);
}

/** 그 봉지를 어디서 가져오나. 받을 수 없으면 까닭을 400 으로 던진다. 생산 창고 재고가 있으면 그쪽이 먼저다 — 봉지가 창고로 돌아온 것이다. */
export async function judgeBagTakeover(db: Db, workOrderId: bigint, bag: Bag): Promise<BagSource> {
  const inProduction = await productionStockOf(db, workOrderId, bag);
  if (inProduction !== null) return inProduction;

  const issue = latestWorkOrderIssues(await issueCandidates(db, [bag.lot_id])).get(bag.lot_id);
  const holders: BagHolder[] = [];
  for (const { workOrderId: holderId } of issue === undefined ? [] : holdingsOf(issue)) {
    const facts = await loadIssuedLots(db, holderId);
    const lot = facts.lots.find((row) => row.lotId === bag.lot_id);
    if (lot === undefined || remainingQty(lot.tally).isZero()) continue;
    // 투입을 스캔하지 않는 공정과 최종 마감된 W/O 는 그 봉지를 썼는지 알 수 없다 — 쓴 것으로 본다.
    const known = await scansInput(db, holderId) && !facts.trackingSystem && !(await finalizedWorkOrderIds(db, [holderId])).has(holderId);
    if (!known || !isUnusedBag(lot)) throw refuse(BAG_MESSAGES.USED_ELSEWHERE);
    holders.push({ workOrderId: holderId, qty: remainingQty(lot.tally) });
  }
  if (holders.length > 0) return { warehouseId: null, holders, qty: sumOf(holders.map((row) => row.qty)) };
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
  if (pickable.length === 0) throw refuse(BAG_MESSAGES.PICKED);
  const warehouseId = pickable[0].warehouse_id;
  return { warehouseId, holders: [], qty: sumOf(pickable.filter((row) => row.warehouse_id === warehouseId).map((row) => row.available_qty)) };
}

async function scansInput(db: Db, workOrderId: bigint): Promise<boolean> {
  const row = await db.work_order.findUniqueOrThrow({
    where: { work_order_id: workOrderId }, select: { routing_operation: { select: { material_input_managed: true } } },
  });
  return row.routing_operation.material_input_managed;
}

export interface TakeoverInput {
  workOrderId: bigint;
  bag: Bag;
  plantId: bigint;
  consumptionId: bigint;
  /** 생산 창고 봉지일 때만 있다. */
  numbers: AutoIssueNumbers | null;
  businessDate: string;
  occurredAt: Date;
  workerId: bigint;
  appUserId: number | undefined;
  terminal: boolean;
}

/** 이 W/O 가 내놓을 수 있는 안 쓴 봉지. 사람이 넘겨준 봉지는 작업 시작이 투입으로 적으므로 뺀다. 스캔한 봉지와 양이 같은 것 먼저, 그다음 늦게 출고된 것(`loadIssuedLots` 순서). */
async function spareBags(tx: Db, workOrderId: bigint, bag: Bag, qty: Prisma.Decimal): Promise<IssuedLot[]> {
  const handed = new Set((await tx.work_order_close_adjustment.findMany({
    where: { to_work_order_id: workOrderId, kind_code: ADJUSTMENT_KIND.TRANSFER, cancelled_at: null, auto_consumption_id: null }, select: { lot_id: true },
  })).map((row) => row.lot_id));
  const spare = (await loadIssuedLots(tx, workOrderId)).lots.filter((lot) =>
    lot.itemId === bag.item_id && lot.uomId === bag.uom_id && lot.lotId !== bag.lot_id && lot.lotTypeCode === 'MATERIAL' && !handed.has(lot.lotId) && isUnusedBag(lot));
  const normal = new Set((await tx.lot.findMany({
    where: { lot_id: { in: spare.map((lot) => lot.lotId) }, status_code: 'NORMAL', lot_hold: { none: { released_at: null } } }, select: { lot_id: true },
  })).map((row) => row.lot_id));
  const exact = (lot: IssuedLot) => (remainingQty(lot.tally).equals(qty) ? 0 : 1);
  return spare.filter((lot) => normal.has(lot.lotId)).sort((a, b) => exact(a) - exact(b));
}

/**
 * 투입 트랜잭션 안 — 봉지들을 잠그고 다시 판정한 뒤 봉지를 이 W/O 로 가져온다. 봉지 자물쇠가 같은 봉지의 다른 투입(`FOR SHARE`) · 피킹 ·
 * 반납 · 이관과 줄을 세운다. 내놓을 봉지가 모자라면 모자란 채로 받는다 — 그만큼 더 가져다 쓴 것이다.
 */
export async function takeOverBag(tx: Db, deps: AutoIssueDeps, input: TakeoverInput): Promise<void> {
  const { workOrderId, bag, numbers } = input;
  if (numbers !== null) await lockOpenRequests(tx, workOrderId);
  const candidates = await spareBags(tx, workOrderId, bag, new Prisma.Decimal(0));
  const locked = [...new Set([bag.lot_id, ...candidates.map((lot) => lot.lotId)])];
  await tx.$queryRaw`SELECT lot_id FROM trace.lot WHERE lot_id = ANY(${locked}::bigint[]) ORDER BY lot_id FOR NO KEY UPDATE`;
  // 창고에서 가져오기로 하고 번호까지 받았는데 그사이 재고가 없어졌으면 다시 스캔하게 한다.
  const source = numbers === null ? await judgeBagTakeover(tx, workOrderId, bag) : await productionStockOf(tx, workOrderId, bag);
  if (source === null) throw refuse(BAG_MESSAGES.CHANGED, ERROR_CODE.STATE_LOCKED);
  const spares = async (qty: Prisma.Decimal) => (await spareBags(tx, workOrderId, bag, qty)).filter((lot) => locked.includes(lot.lotId));
  if (source.warehouseId === null) {
    await swapBags(tx, input, source.holders, await spares(source.qty));
    return;
  }
  // 번호는 트랜잭션 밖에서 받는다 — 그사이 봉지가 창고로 돌아왔으면 번호가 없어 다시 스캔하게 한다.
  if (numbers === null) throw refuse(BAG_MESSAGES.CHANGED, ERROR_CODE.STATE_LOCKED);
  const issue = { ...input, numbers, warehouseId: source.warehouseId };
  const candidatesNow = await spares(source.qty);
  const swappable = sumOf(candidatesNow.map((lot) => remainingQty(lot.tally))).greaterThanOrEqualTo(source.qty);
  // 맞바꿀 봉지가 모자라면 아직 안 나간 출고 요청을 채우는 것이다 — 요청에 남은 양을 넘는 만큼만 되돌린다.
  const target = swappable ? null : await openRequestLineFor(tx, workOrderId, bag);
  const { qty, locationId } = await issueBag(tx, deps, issue, target);
  const back = target === null ? qty : qty.minus(target.openQty);
  if (back.greaterThan(0)) await returnSpares(tx, deps.posting, issue, candidatesNow, back, locationId);
  if (target !== null) await cancelFilledPickings(tx, deps.documentState, workOrderId, target.requestId, input.appUserId);
}

/** 넘겨받은 봉지를 내준 W/O 는 그만큼 창고에서 다시 받아야 한다 — 이관 취소처럼 열린 피킹 지시가 없으면 낸다. 채번 때문에 커밋 뒤에 부른다. */
export async function repickAfterTakeover(deps: Parameters<typeof repickWorkOrderRequests>[0], lotId: bigint, source: BagSource, appUserId: number | undefined): Promise<void> {
  if (source.holders.length === 0) return;
  const handed = await deps.prisma.work_order_close_adjustment.findMany({
    where: { to_work_order_id: { in: source.holders.map((row) => row.workOrderId) }, lot_id: lotId, kind_code: ADJUSTMENT_KIND.TRANSFER, cancelled_at: null, auto_consumption_id: null },
    distinct: ['to_work_order_id'], select: { to_work_order_id: true },
  });
  for (const row of handed) await repickWorkOrderRequests(deps, row.to_work_order_id as bigint, appUserId ?? null);
}

/** 다른 W/O 의 봉지 — 그 W/O 에서 이 W/O 로, 이 W/O 의 안 쓴 봉지를 같은 양만큼 그 W/O 로 이관한다. */
async function swapBags(tx: Db, input: TakeoverInput, holders: readonly BagHolder[], spares: readonly IssuedLot[]): Promise<void> {
  const { workOrderId, bag } = input;
  const holderIds = holders.map((row) => row.workOrderId);
  // 그 W/O 의 최종 마감(`FOR UPDATE`)과 줄을 세운다 — 마감이 먼저 끝났으면 거절한다.
  await tx.$queryRaw`SELECT work_order_id FROM production.work_order WHERE work_order_id = ANY(${holderIds}::bigint[]) ORDER BY work_order_id FOR SHARE`;
  if ((await finalizedWorkOrderIds(tx, holderIds)).size > 0) throw refuse(BAG_MESSAGES.USED_ELSEWHERE);
  const spare = spares.map((lot) => ({ lotId: lot.lotId, left: remainingQty(lot.tally) }));
  const rows: { from: bigint; to: bigint; lotId: bigint; qty: Prisma.Decimal }[] = [];
  for (const holder of holders) {
    rows.push({ from: holder.workOrderId, to: workOrderId, lotId: bag.lot_id, qty: holder.qty });
    let need = holder.qty;
    // 한 봉지는 한 W/O 에만 보낸다 — 남은 양이 있어도 다음 W/O 로 나누지 않는다.
    while (need.greaterThan(0) && spare.length > 0) {
      const { lotId, left } = spare.shift() as (typeof spare)[number];
      const qty = Prisma.Decimal.min(need, left);
      rows.push({ from: workOrderId, to: holder.workOrderId, lotId, qty });
      need = need.minus(qty);
    }
  }
  await tx.work_order_close_adjustment.createMany({
    data: rows.map((row) => ({
      work_order_id: row.from, to_work_order_id: row.to, kind_code: ADJUSTMENT_KIND.TRANSFER, item_id: bag.item_id, lot_id: row.lotId, qty: row.qty, uom_id: bag.uom_id,
      reason_text: SWAP_REASON, auto_consumption_id: input.consumptionId, terminal_kind_code: input.terminal ? 'POP' : null, worker_id: input.workerId,
      created_by: input.appUserId === undefined ? null : BigInt(input.appUserId),
    })),
  });
}
