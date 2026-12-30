import { Prisma } from '@prisma/client';

import { StockShare } from '../../../core/material-issue/stock-cover';
import { allocateStock } from '../../../core/picking';
import { lotsPickedElsewhere } from './completion-preview';

const ZERO = new Prisma.Decimal(0);

export interface GuideLocation {
  locationId: number;
  locationCode: string;
  locationAlias: string | null;
  qty: number;
}

export interface LocationGuide {
  /** 품목마다 — 지금 집으면 나갈 양(통째라 남은 양보다 클 수 있다). */
  issueQty: Map<bigint, Prisma.Decimal>;
  /** 품목마다 — 그 LOT 들의 위치(배정 순서 · 같은 위치는 합침). LOT 번호는 싣지 않는다. */
  locations: Map<bigint, GuideLocation[]>;
}

/**
 * 위치 안내(품목 단위 피킹 1단계 ② · 사용자 결정 2026-12-14) — 이 지시서가 맡은 남은 양만큼 «지금 완료하면 나갈 LOT» 을 완료
 * 미리보기와 같은 배정(오래된 순 · 통째 · 다른 지시서가 집은 LOT 제외)으로 골라 위치만 알린다. 막지 않는다 — 아무 LOT 이나 찍어도 된다.
 * 피킹이 0건이면 미리보기와 입력이 같아 품목별 양이 미리보기 출고 수량과 같다.
 * `shares` — 품목 단위 지시서(사용자 결정 2026-12-26). 순서대로 나눈 재고만큼만, 통째가 아니라 필요한 수량으로 안내한다.
 */
export async function locationGuide(
  db: Prisma.TransactionClient,
  order: { picking_order_id: bigint; warehouse_id: bigint },
  requestLines: readonly { material_issue_request_line_id: bigint; line_no: number; item_id: bigint; uom_id: bigint; requested_qty: Prisma.Decimal }[],
  lines: readonly { material_issue_request_line_id: bigint | null; picked_qty: Prisma.Decimal }[],
  shares?: ReadonlyMap<bigint, StockShare>,
): Promise<LocationGuide> {
  const pickedOf = (lineId: bigint) => lines.filter((l) => l.material_issue_request_line_id === lineId).reduce((s, l) => s.plus(l.picked_qty), ZERO);
  const demands = requestLines
    .map((line) => ({
      line,
      qty: shares === undefined
        ? line.requested_qty.minus(pickedOf(line.material_issue_request_line_id)) : (shares.get(line.material_issue_request_line_id)?.coveredQty ?? ZERO),
    }))
    .filter(({ qty }) => qty.gt(0))
    .map(({ line, qty }) => ({ lineNo: line.line_no, itemId: line.item_id, uomId: line.uom_id, qty }));
  if (demands.length === 0) return { issueQty: new Map(), locations: new Map() };
  const warehouse = await db.warehouse.findUniqueOrThrow({ where: { warehouse_id: order.warehouse_id }, select: { plant_id: true } });
  const allocation = await allocateStock(db, {
    plantId: warehouse.plant_id, warehouseId: order.warehouse_id, wholeLot: shares === undefined,
    // 품목 단위는 LOT 을 나눠 집는다 — 다른 지시서가 일부 집은 LOT 도 남은 양은 쓴다.
    ...(shares === undefined ? { excludeLotIds: await lotsPickedElsewhere(db, order) } : {}), ownPickingOrderId: order.picking_order_id,
    demands,
  });
  const drafts = allocation.orders.flatMap((o) => o.lines);
  const placeOf = new Map((await db.location.findMany({
    where: { location_id: { in: [...new Set(drafts.map((d) => d.locationId))] } }, select: { location_id: true, location_code: true, alias_name: true },
  })).map((row) => [row.location_id, row]));
  const issueQty = new Map<bigint, Prisma.Decimal>();
  const locations = new Map<bigint, GuideLocation[]>();
  for (const draft of drafts) {
    issueQty.set(draft.itemId, (issueQty.get(draft.itemId) ?? ZERO).plus(draft.plannedQty));
    const places = locations.get(draft.itemId) ?? [];
    const same = places.find((place) => place.locationId === Number(draft.locationId));
    const place = placeOf.get(draft.locationId);
    if (same === undefined) {
      places.push({
        locationId: Number(draft.locationId), locationCode: place?.location_code ?? '', locationAlias: place?.alias_name ?? null, qty: draft.plannedQty.toNumber(),
      });
    } else same.qty = new Prisma.Decimal(same.qty).plus(draft.plannedQty).toNumber();
    locations.set(draft.itemId, places);
  }
  return { issueQty, locations };
}
