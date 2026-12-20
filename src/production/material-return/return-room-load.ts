import { Prisma } from '@prisma/client';

import { RETURN_TOLERANCE_PCT } from '../../core/lot';
import { localDate } from '../../planning/production-plan/plan-window';
import { expectedConsumption, splitByRegrind } from '../work-order/expected-consumption';
import { loadResults } from '../work-order/final-close-load';
import { loadIssuedLots } from '../work-order/issued-lots';
import { finalizedWorkOrderIds } from '../work-order/final-close-guard';
import { holdingCaps, holdingsOf, issueCandidates, latestWorkOrderIssues } from './return-attribution';
import { ItemRoom, RoomLot, itemReturnRoom } from './return-room';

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

/**
 * W/O 하나의 품목별 반납 여지(`return-room.ts`) — 기대 사용량은 최종 마감 대조와 같은 셈(`expectedConsumption` · 실적 합),
 * LOT 재료는 W/O 출고 LOT 집계(`loadIssuedLots`), 허용 % 는 상수(`RETURN_TOLERANCE_PCT`).
 *
 * ⭐ 창고 반납은 W/O 귀속분(집계)과 그 LOT 의 «지금 가진 출고 라인» 반납 중 큰 값이다 — 최종 마감 뒤의 반납은 귀속 없음이라
 *    집계에 들지 않는데, 빼지 않으면 마감 뒤에 같은 여지로 몇 번이고 받는다.
 */
export async function loadItemRooms(db: Db, workOrderId: bigint, itemIds: readonly bigint[]): Promise<Map<bigint, ItemRoom | null>> {
  const wo = await db.work_order.findUniqueOrThrow({
    where: { work_order_id: workOrderId },
    select: {
      work_order_type_code: true, routing_operation_id: true,
      production_plan: { select: { bom_id: true, bom: { select: { base_qty: true } }, production_order: { select: { plant: { select: { timezone_code: true } } } } } },
    },
  });
  const plan = wo.production_plan;
  const today = localDate(new Date(), plan?.production_order.plant.timezone_code ?? 'Asia/Ho_Chi_Minh');
  const [issued, { producedTotal }] = await Promise.all([loadIssuedLots(db, workOrderId), loadResults(db, workOrderId)]);
  // 재생재가 섞였으면 신재 기대를 가진 양 비율로 나눈다 — 최종 마감 대조와 같은 몫(사용자 결정 2026-12-16).
  const expected = await splitByRegrind(db, await expectedConsumption(db, {
    bomId: plan?.bom_id ?? null, baseQty: plan?.bom.base_qty ?? null, workOrderTypeCode: wo.work_order_type_code,
    routingOperationId: wo.routing_operation_id, producedTotal, today,
  }), issued.lots);
  const lots = issued.lots.filter((lot) => itemIds.includes(lot.itemId));
  const latest = latestWorkOrderIssues(await issueCandidates(db, lots.map((lot) => lot.lotId)));
  const holders = [...new Set([...latest.values()].flatMap((issue) => holdingsOf(issue).map((h) => h.workOrderId)))];
  const finalized = await finalizedWorkOrderIds(db, holders);
  // 이 W/O 가 그 LOT 을 지금 가졌으면 그 출고 라인의 이 W/O 귀속 반납 + 최종 마감이면 이 W/O 가 떠안은 귀속 없음 반납
  // (마감 W/O 가 둘이어도 `holdingCaps` 순서로 나눠 한 번만 센다).
  const held = (lotId: bigint) => {
    const issue = latest.get(lotId);
    const mine = issue === undefined ? undefined : holdingCaps(issue, holdingsOf(issue), finalized).find((c) => c.holding.workOrderId === workOrderId);
    if (issue === undefined || mine === undefined) return ZERO;
    return issue.returns.filter((row) => row.workOrderId === workOrderId).reduce((acc, row) => acc.plus(row.qty), mine.absorbed);
  };

  const rooms = new Map<bigint, ItemRoom | null>();
  for (const itemId of new Set(itemIds)) {
    const mine: RoomLot[] = lots.filter((lot) => lot.itemId === itemId)
      .map((lot) => ({ tally: lot.tally, warehouseReturned: Prisma.Decimal.max(lot.tally.warehouseReturn, held(lot.lotId)) }));
    // BOM 에 없는 품목은 기대 0 — 최종 마감 대조(`reconcileRows`)와 같다.
    const itemExpected = expected.has(itemId) ? (expected.get(itemId) ?? null) : ZERO;
    rooms.set(itemId, itemReturnRoom(mine, itemExpected, RETURN_TOLERANCE_PCT));
  }
  return rooms;
}
