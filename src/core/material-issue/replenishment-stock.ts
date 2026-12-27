import { Prisma } from '@prisma/client';

import { ACTIVE_REQUEST_STATUSES, availableQty, pairKey, plannedLines, sumPlanned } from './planned-stock';
import { itemLevelShares } from './stock-cover';

/**
 * 생산 창고의 보충 판단 값(피처 004 · data-model 「계산 값」). 관리 품목 목록과 자동 보충이 같은 식을 쓴다 — 저장하지 않는다.
 * - 가용: 피킹이 집을 수 있는 잔액(적치 대기 위치 포함)
 * - 출고 예정: 그 생산 창고가 출발지인 활성 요청 줄의 미피킹 양(003)
 * - 쓸 수 있는 양 = 가용 − 출고 예정(음수일 수 있다)
 * - 진행 중 보충: 그 생산 창고로 들어오는 활성·닫히지 않은 창고 보충 요청 줄의 미출고 합 + 그 생산 창고로 오는 이동 중(보냈고 아직 받지 않은 양)
 *   — 이동 중으로 출고하면 요청은 출고된 것으로 줄지만 재고는 아직 가용이 아니다. 빼면 같은 양을 다시 보충한다(사용자 결정 2026-12-21).
 */

const ZERO = new Prisma.Decimal(0);

export interface ReplenishmentStock {
  availableQty: Prisma.Decimal;
  plannedQty: Prisma.Decimal;
  usableQty: Prisma.Decimal;
  inProgressQty: Prisma.Decimal;
  /** 진행 중 보충 가운데 아직 출고하지 않은 양 · 이동 중 — 합이 inProgressQty 다. */
  pendingIssueQty: Prisma.Decimal;
  inTransitQty: Prisma.Decimal;
  /** 아직 출고하지 않은 양 가운데 자재 창고 재고로 못 채우는 양 — 요청했지만 오지 않는다(사용자 결정 2026-12-26). */
  noStockQty: Prisma.Decimal;
  /** 진행 중 보충 요청 수(요청 단위) — 관리 품목을 지울 때 안내용. */
  inProgressRequestCount: number;
}

/** (생산 창고, 품목) 쌍마다. 질의 수는 쌍 수와 상관없다. */
export async function replenishmentStock(
  db: Prisma.TransactionClient,
  pairs: readonly { warehouseId: bigint; itemId: bigint }[],
): Promise<Map<string, ReplenishmentStock>> {
  const result = new Map<string, ReplenishmentStock>();
  if (pairs.length === 0) return result;
  const warehouseIds = [...new Set(pairs.map((p) => p.warehouseId))];
  const itemIds = [...new Set(pairs.map((p) => p.itemId))];
  const [available, planned, incoming, inTransit] = await Promise.all([
    availableQty(db, warehouseIds, itemIds),
    plannedLines(db, { warehouseIds, itemIds }).then(sumPlanned),
    db.material_issue_request_line.findMany({
      where: {
        item_id: { in: itemIds },
        material_issue_request: {
          request_type_code: 'REPLENISHMENT',
          status_code: { in: ACTIVE_REQUEST_STATUSES },
          closed_at: null,
          location: { warehouse_id: { in: warehouseIds } },
        },
      },
      select: {
        material_issue_request_line_id: true,
        item_id: true,
        requested_qty: true,
        issued_qty: true,
        material_issue_request_id: true,
        material_issue_request: { select: { source_warehouse_id: true, location: { select: { warehouse_id: true } } } },
      },
    }),
    db.inventory_balance.groupBy({
      by: ['warehouse_id', 'item_id'],
      // 0 인 줄은 합에 보태는 것이 없고, 이 조건이 있어야 수량이 있는 줄만 담은 부분 색인을 탄다.
      where: { warehouse_id: { in: warehouseIds }, item_id: { in: itemIds }, inventory_status_code: 'IN_TRANSIT', on_hand_qty: { not: 0 } },
      _sum: { on_hand_qty: true },
    }),
  ]);
  const shares = await itemLevelShares(db, [...new Set(incoming.flatMap((line) => line.material_issue_request.source_warehouse_id ?? []))]);
  const inProgress = new Map<string, { qty: Prisma.Decimal; noStock: Prisma.Decimal; requests: Set<bigint> }>();
  for (const line of incoming) {
    const location = line.material_issue_request.location;
    if (location === null) continue;
    const key = pairKey(location.warehouse_id, line.item_id);
    const cur = inProgress.get(key) ?? { qty: ZERO, noStock: ZERO, requests: new Set<bigint>() };
    cur.requests.add(line.material_issue_request_id);
    inProgress.set(key, {
      qty: cur.qty.plus(Prisma.Decimal.max(line.requested_qty.minus(line.issued_qty), ZERO)),
      noStock: cur.noStock.plus(shares.get(line.material_issue_request_line_id)?.noStockQty ?? ZERO),
      requests: cur.requests,
    });
  }
  const onTheWay = new Map(inTransit.map((row) => [pairKey(row.warehouse_id, row.item_id), row._sum.on_hand_qty ?? ZERO]));
  for (const { warehouseId, itemId } of pairs) {
    const key = pairKey(warehouseId, itemId);
    const avail = available.get(key) ?? ZERO;
    const plan = planned.get(key) ?? ZERO;
    const incomingPair = inProgress.get(key);
    result.set(key, {
      availableQty: avail,
      plannedQty: plan,
      usableQty: avail.minus(plan),
      inProgressQty: (incomingPair?.qty ?? ZERO).plus(onTheWay.get(key) ?? ZERO),
      pendingIssueQty: incomingPair?.qty ?? ZERO,
      inTransitQty: onTheWay.get(key) ?? ZERO,
      noStockQty: incomingPair?.noStock ?? ZERO,
      inProgressRequestCount: incomingPair?.requests.size ?? 0,
    });
  }
  return result;
}
