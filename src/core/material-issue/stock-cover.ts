import { Prisma } from '@prisma/client';

import { PlannedLine, availableQty, pairKey, plannedLines } from './planned-stock';

const ZERO = new Prisma.Decimal(0);

/** 품목 단위 요청 줄의 남은 양 가운데 자재 창고 재고로 채우는 양과 못 채우는 양. */
export interface StockShare {
  coveredQty: Prisma.Decimal;
  noStockQty: Prisma.Decimal;
}

/** 줄마다 나눈 재고와, 나누기 전 (창고, 품목)별 가용 합(`pairKey`). */
export interface ItemLevelStock {
  shares: Map<bigint, StockShare>;
  available: ReadonlyMap<string, Prisma.Decimal>;
}

export async function itemLevelShares(db: Prisma.TransactionClient, warehouseIds: readonly bigint[]): Promise<Map<bigint, StockShare>> {
  return (await itemLevelStock(db, warehouseIds)).shares;
}

/**
 * 품목 단위 지시서의 요청 줄마다 자재 창고 재고를 나눈다(사용자 결정 2026-12-26). 재고 없이 요청할 수 있어 요청 합이 재고를 넘는다 —
 * 줄 피킹 지시서(LOT 을 이미 잡았다)에 먼저 주고, 품목 단위끼리는 긴급 → 도착 기한이 빠른 순 → 먼저 낸 순이다.
 * 저장하지 않는다 — 재고가 움직일 때마다 바뀐다. 안내와 셈일 뿐 피킹을 막지 않는다.
 * 창고 안의 요청을 모두 봐야 나눌 수 있어 창고로만 좁힌다. 품목 단위 지시서가 없으면 빈 맵이다.
 */
export async function itemLevelStock(db: Prisma.TransactionClient, warehouseIds: readonly bigint[]): Promise<ItemLevelStock> {
  const orders = await db.picking_order.findMany({
    where: { item_level: true, status_code: 'REGISTERED', source_document_type_code: 'MATERIAL_ISSUE_REQUEST', warehouse_id: { in: [...warehouseIds] } },
    select: { source_document_id: true, warehouse_id: true },
  });
  if (orders.length === 0) return { shares: new Map(), available: new Map() };
  const requests = await db.material_issue_request.findMany({
    where: { material_issue_request_id: { in: orders.map((order) => order.source_document_id) } },
    select: { material_issue_request_id: true, is_urgent: true, required_at: true, material_issue_request_line: { select: { item_id: true } } },
  });
  const requestOf = new Map(requests.map((request) => [request.material_issue_request_id, request]));
  const itemIds = [...new Set(requests.flatMap((request) => request.material_issue_request_line.map((line) => line.item_id)))];
  const scope = [...new Set(orders.map((order) => order.warehouse_id))];
  const [lines, available] = await Promise.all([plannedLines(db, { warehouseIds: scope, itemIds }), availableQty(db, scope, itemIds)]);
  const left = new Map(available);

  const rank = (line: PlannedLine): [number, number, number] => {
    const request = requestOf.get(line.requestId);
    return request === undefined ? [0, 0, 0] : [1, request.is_urgent ? 0 : 1, request.required_at?.getTime() ?? Number.MAX_SAFE_INTEGER];
  };
  const ordered = lines.map((line) => ({ line, rank: rank(line) }))
    .sort((a, b) => a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1] || a.rank[2] - b.rank[2] || (a.line.requestLineId < b.line.requestLineId ? -1 : 1));
  const shares = new Map<bigint, StockShare>();
  for (const { line } of ordered) {
    const key = pairKey(line.warehouseId, line.itemId);
    const coveredQty = Prisma.Decimal.max(Prisma.Decimal.min(line.plannedQty, left.get(key) ?? ZERO), ZERO);
    left.set(key, (left.get(key) ?? ZERO).minus(coveredQty));
    if (requestOf.has(line.requestId)) shares.set(line.requestLineId, { coveredQty, noStockQty: line.plannedQty.minus(coveredQty) });
  }
  return { shares, available };
}
