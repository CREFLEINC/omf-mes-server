import { Prisma } from '@prisma/client';

import { policyNumeric } from '../../app/policy/plant-policy-text';
import { localDate } from '../../planning/production-plan/plan-window';
import { expectedConsumption } from '../work-order/expected-consumption';
import { loadResults } from '../work-order/final-close-load';
import { loadIssuedLots } from '../work-order/issued-lots';
import { issueCandidates, holdingOf, latestWorkOrderIssues } from './return-attribution';
import { ItemRoom, RoomLot, itemReturnRoom } from './return-room';

type Db = Prisma.TransactionClient;
const ZERO = new Prisma.Decimal(0);
export const RETURN_TOLERANCE_POLICY = 'MATERIAL_RETURN_TOLERANCE_PCT';

/**
 * 반납 등록이 LOT 을 잠근 «뒤» 그 LOT 들을 지금 가진 W/O 마다 거는 자물쇠 — 다른 LOT 이라도 같은 W/O 의 품목 여지를 함께 쓴다.
 * LOT 이 잠겨 있어 가진 W/O 가 그사이 바뀌지 않는다(넘김도 LOT 을 잠근다). 행 잠금이 아니라 advisory 라 소모 조정·최종 마감의
 * W/O 행 잠금과 엇갈리지 않는다.
 */
export async function lockReturnRooms(db: Db, lotIds: readonly bigint[]): Promise<void> {
  const holders = [...new Set([...latestWorkOrderIssues(await issueCandidates(db, lotIds)).values()].map((issue) => holdingOf(issue).workOrderId))]
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const workOrderId of holders) {
    await db.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`material-return-room:${workOrderId}`}, 0))::text`;
  }
}

/**
 * W/O 하나의 품목별 반납 여지(`return-room.ts`) — 기대 사용량은 최종 마감 대조와 같은 셈(`expectedConsumption` · 실적 합),
 * LOT 재료는 W/O 출고 LOT 집계(`loadIssuedLots`), 허용 % 는 운영 정책(품목 › 공정 › 공장 · 없으면 0).
 *
 * ⭐ 창고 반납은 W/O 귀속분(집계)과 그 LOT 의 «지금 가진 출고 라인» 반납 중 큰 값이다 — 최종 마감 뒤의 반납은 귀속 없음이라
 *    집계에 들지 않는데, 빼지 않으면 마감 뒤에 같은 여지로 몇 번이고 받는다.
 */
export async function loadItemRooms(db: Db, workOrderId: bigint, itemIds: readonly bigint[]): Promise<Map<bigint, ItemRoom | null>> {
  const wo = await db.work_order.findUniqueOrThrow({
    where: { work_order_id: workOrderId },
    select: {
      work_order_type_code: true, routing_operation_id: true, routing_operation: { select: { process_id: true } },
      production_line: { select: { plant_id: true } },
      production_plan: { select: { bom_id: true, bom: { select: { base_qty: true } }, production_order: { select: { plant_id: true, plant: { select: { timezone_code: true } } } } } },
    },
  });
  const plan = wo.production_plan;
  const today = localDate(new Date(), plan?.production_order.plant.timezone_code ?? 'Asia/Ho_Chi_Minh');
  const plantId = plan?.production_order.plant_id ?? wo.production_line?.plant_id ?? null;
  const [issued, { producedTotal }] = await Promise.all([loadIssuedLots(db, workOrderId), loadResults(db, workOrderId)]);
  const expected = await expectedConsumption(db, {
    bomId: plan?.bom_id ?? null, baseQty: plan?.bom.base_qty ?? null, workOrderTypeCode: wo.work_order_type_code,
    routingOperationId: wo.routing_operation_id, producedTotal, today,
  });
  const lots = issued.lots.filter((lot) => itemIds.includes(lot.itemId));
  const latest = latestWorkOrderIssues(await issueCandidates(db, lots.map((lot) => lot.lotId)));
  const held = (lotId: bigint) => {
    const issue = latest.get(lotId);
    return issue !== undefined && holdingOf(issue).workOrderId === workOrderId ? issue.returned : ZERO;
  };

  const rooms = new Map<bigint, ItemRoom | null>();
  for (const itemId of new Set(itemIds)) {
    const mine: RoomLot[] = lots.filter((lot) => lot.itemId === itemId)
      .map((lot) => ({ tally: lot.tally, warehouseReturned: Prisma.Decimal.max(lot.tally.warehouseReturn, held(lot.lotId)) }));
    // BOM 에 없는 품목은 기대 0 — 최종 마감 대조(`reconcileRows`)와 같다.
    const itemExpected = expected.has(itemId) ? (expected.get(itemId) ?? null) : ZERO;
    const pct = await policyNumeric(db, RETURN_TOLERANCE_POLICY, {
      itemId: Number(itemId), processId: Number(wo.routing_operation.process_id), ...(plantId === null ? {} : { plantId: Number(plantId) }),
    }, today);
    rooms.set(itemId, itemReturnRoom(mine, itemExpected, pct ?? ZERO));
  }
  return rooms;
}
