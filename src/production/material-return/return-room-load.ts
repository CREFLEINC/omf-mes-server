import { Prisma } from '@prisma/client';

import { regrindOf } from '../../core/bom';
import { RETURN_TOLERANCE_PCT } from '../../core/lot';
import { localDate } from '../../planning/production-plan/plan-window';
import { expectedConsumptionMany, regrindShare } from '../work-order/expected-consumption';
import { producedTotalsOf } from '../work-order/final-close-load';
import { IssuedLot, loadIssuedLotsMany } from '../work-order/issued-lots';
import { finalizedWorkOrderIds } from '../work-order/final-close-guard';
import { holdingCaps, holdingsOf, issueCandidates, latestWorkOrderIssues } from './return-attribution';
import { ItemRoom, RoomLot, itemReturnRoom, lotLeftAfterDiscard } from './return-room';

type Db = Prisma.TransactionClient;
const ZERO = new Prisma.Decimal(0);

/**
 * 반납 등록이 LOT 을 잠근 «뒤» 그 LOT 들을 지금 가진 W/O(넘겼으면 보낸 W/O·받은 W/O 모두)마다 거는 자물쇠 — 다른 LOT 이라도 같은 W/O 의 품목 여지를 함께 쓴다.
 * LOT 이 잠겨 있어 가진 W/O 가 그사이 바뀌지 않는다(넘김도 LOT 을 잠근다). 행 잠금이 아니라 advisory 라 소모 조정·최종 마감의
 * W/O 행 잠금과 엇갈리지 않는다.
 * W/O 행도 여기서 `FOR SHARE` 로 잡는다 — 출고 취소(`FOR NO KEY UPDATE`)가 끝난 뒤 판정이 출고를 다시 읽어야 취소된 출고에 반납이 붙지 않는다.
 */
export async function lockReturnRooms(db: Db, lotIds: readonly bigint[]): Promise<void> {
  const holders = [...new Set([...latestWorkOrderIssues(await issueCandidates(db, lotIds)).values()].flatMap((issue) => holdingsOf(issue).map((h) => h.workOrderId)))]
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const workOrderId of holders) {
    await db.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`material-return-room:${workOrderId}`}, 0))::text`;
  }
  await db.$queryRaw`SELECT work_order_id FROM production.work_order WHERE work_order_id = ANY(${holders}::bigint[]) ORDER BY work_order_id FOR SHARE`;
}

/** W/O 하나의 반납 여지 — 품목마다의 여지와, 버린 양(폐기·퍼지)이 있는 LOT 의 남은 양. */
export interface ReturnRooms { items: Map<bigint, ItemRoom | null>; discardedLots: Map<bigint, Prisma.Decimal> }

/** 한 번에 묶어 읽는 W/O 수 — 한 문장에 싣는 LOT id 가 바인드 변수 한도(32,767)를 넘지 않을 만큼. */
const WORK_ORDERS_PER_READ = 500;

/**
 * W/O 마다 품목별 반납 여지(`return-room.ts`) — 기대 사용량은 최종 마감 대조와 같은 셈(`expectedConsumptionMany` · 실적 합),
 * LOT 재료는 W/O 출고 LOT 집계(`loadIssuedLotsMany`), 허용 % 는 상수(`RETURN_TOLERANCE_PCT`). `items` 는 W/O → 볼 품목이다.
 *
 * ⭐ 창고 반납은 W/O 귀속분(집계)에 이 W/O 가 떠안은 귀속 없음 반납을 더한다 — 최종 마감 뒤의 반납은 귀속 없음이라
 *    집계에 들지 않는데, 빼지 않으면 마감 뒤에 같은 여지로 몇 번이고 받는다.
 */
export async function loadItemRooms(db: Db, items: ReadonlyMap<bigint, readonly bigint[]>): Promise<Map<bigint, ReturnRooms>> {
  const rooms = new Map<bigint, ReturnRooms>();
  const all = [...items];
  for (let at = 0; at < all.length; at += WORK_ORDERS_PER_READ) {
    for (const [workOrderId, room] of await readRooms(db, new Map(all.slice(at, at + WORK_ORDERS_PER_READ)))) rooms.set(workOrderId, room);
  }
  return rooms;
}

async function readRooms(db: Db, items: ReadonlyMap<bigint, readonly bigint[]>): Promise<Map<bigint, ReturnRooms>> {
  const ids = [...items.keys()];
  const [orders, issued, produced] = await Promise.all([
    db.work_order.findMany({
      where: { work_order_id: { in: ids } },
      select: {
        work_order_id: true, work_order_type_code: true, routing_operation_id: true,
        production_plan: { select: { bom_id: true, bom: { select: { base_qty: true } }, production_order: { select: { plant: { select: { timezone_code: true } } } } } },
      },
    }),
    loadIssuedLotsMany(db, ids),
    producedTotalsOf(db, ids),
  ]);
  const expected = await expectedConsumptionMany(db, orders.map(({ production_plan: plan, ...wo }) => ({
    bomId: plan?.bom_id ?? null, baseQty: plan?.bom.base_qty ?? null, workOrderTypeCode: wo.work_order_type_code, routingOperationId: wo.routing_operation_id,
    producedTotal: produced.get(wo.work_order_id) ?? ZERO, today: localDate(new Date(), plan?.production_order.plant.timezone_code ?? 'Asia/Ho_Chi_Minh'),
  })));
  const regrinds = await regrindOf(db, expected.flatMap((row) => [...row.keys()]));
  const lotsOf = (workOrderId: bigint) => (issued.get(workOrderId)?.lots ?? []).filter((lot) => items.get(workOrderId)?.includes(lot.itemId));
  const latest = latestWorkOrderIssues(await issueCandidates(db, ids.flatMap((id) => lotsOf(id).map((lot) => lot.lotId))));
  const finalized = await finalizedWorkOrderIds(db, [...new Set([...latest.values()].flatMap((issue) => holdingsOf(issue).map((h) => h.workOrderId)))]);
  return new Map(orders.map(({ work_order_id: workOrderId }, i) => {
    // 마감 W/O 가 둘이어도 `holdingCaps` 순서로 나눠 한 번만 센다.
    const absorbed = (lotId: bigint) => {
      const issue = latest.get(lotId);
      return (issue && holdingCaps(issue, holdingsOf(issue), finalized).find((c) => c.holding.workOrderId === workOrderId))?.absorbed ?? ZERO;
    };
    // 재생재가 섞였으면 신재 기대를 가진 양 비율로 나눈다 — 최종 마감 대조와 같은 몫(사용자 결정 2026-12-16).
    const share = regrindShare(regrinds, expected[i], issued.get(workOrderId)?.lots ?? []);
    return [workOrderId, roomsOf(items.get(workOrderId) ?? [], lotsOf(workOrderId), share, absorbed)];
  }));
}

function roomsOf(
  itemIds: readonly bigint[], lots: readonly IssuedLot[], expected: ReadonlyMap<bigint, Prisma.Decimal | null>, absorbed: (lotId: bigint) => Prisma.Decimal,
): ReturnRooms {
  const roomLots = new Map<bigint, RoomLot>(lots.map((lot) => [lot.lotId, { tally: lot.tally, warehouseReturned: lot.tally.warehouseReturn.plus(absorbed(lot.lotId)) }]));
  const rooms = new Map<bigint, ItemRoom | null>();
  for (const itemId of new Set(itemIds)) {
    const mine = lots.filter((lot) => lot.itemId === itemId).map((lot) => roomLots.get(lot.lotId) as RoomLot);
    // BOM 에 없는 품목은 기대 0 — 최종 마감 대조(`reconcileRows`)와 같다.
    const itemExpected = expected.has(itemId) ? (expected.get(itemId) ?? null) : ZERO;
    rooms.set(itemId, itemReturnRoom(mine, itemExpected, RETURN_TOLERANCE_PCT));
  }
  const discardedLots = new Map([...roomLots].flatMap(([lotId, lot]) => {
    const left = lotLeftAfterDiscard(lot);
    return left === null ? [] : [[lotId, left] as const];
  }));
  return { items: rooms, discardedLots };
}
