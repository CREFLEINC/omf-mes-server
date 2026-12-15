import { createHash } from 'node:crypto';

import { Prisma } from '@prisma/client';

import { allocateStock } from '../../../core/picking';
import { exhaustedItems } from './lot-balances';
import { excessOf, hasPicking, itemNeeds, needItemOf } from './need';
import { forThisOrder, pickedOnOtherOrders } from './other-orders';

/**
 * 통째 지시서 출고 완료 미리보기(피처 021 R-6 · FR-011·FR-013·FR-014·FR-015). 같은 함수가 `:complete` 안에서 다시 돈다.
 * - 피킹 0건(UNPICKED): 그 순간 재고로 추천을 다시 배정한다(다른 지시서가 집은 LOT 제외). 못 채우면 부족.
 * - 피킹 1건 이상(PICKED): 집은 LOT 만. 다 집지 않은 품목은 PICKING_INCOMPLETE, 집은 LOT 에 미해제 보류가 있으면 LOT_HELD.
 * token — 목록(LOT·위치·수량)·방식·지시서 version 의 해시. 확인 창을 띄운 뒤 바뀌면 완료가 409 COMPLETION_CHANGED.
 */

export interface PreviewLot {
  lotId: number; lotNo: string; itemId: number; itemCode: string; itemName: string;
  locationId: number; locationCode: string; qty: number; uomCode: string; recommended: boolean;
}
export interface PreviewItem { itemId: number; requestedQty: number; issueQty: number; excessQty: number; shortageQty: number }
export interface PreviewBlocker { code: 'PICKING_INCOMPLETE' | 'LOT_HELD'; itemId?: number; lotNo?: string; remainingQty?: number; reasonCode?: string }
export interface CompletionPreview {
  mode: 'UNPICKED' | 'PICKED';
  lots: PreviewLot[];
  items: PreviewItem[];
  blockers: PreviewBlocker[];
  token: string;
}

interface OrderHead { picking_order_id: bigint; source_document_id: bigint; warehouse_id: bigint; version_no: number }
/** `needItemId` — 그 LOT 이 채우는 요청 품목(재생재 LOT 은 신재 · `needItemOf`). 없으면 `itemId`. */
type Draft = { lotId: bigint; locationId: bigint; itemId: bigint; needItemId?: bigint; qty: Prisma.Decimal; recommended: boolean };

const ZERO = new Prisma.Decimal(0);

export async function completionPreview(db: Prisma.TransactionClient, order: OrderHead): Promise<CompletionPreview> {
  const [allRequestLines, lines, warehouse, other] = await Promise.all([
    db.material_issue_request_line.findMany({ where: { material_issue_request_id: order.source_document_id }, orderBy: { line_no: 'asc' } }),
    db.picking_line.findMany({ where: { picking_order_id: order.picking_order_id }, orderBy: { line_no: 'asc' } }),
    db.warehouse.findUniqueOrThrow({ where: { warehouse_id: order.warehouse_id }, select: { plant_id: true } }),
    pickedOnOtherOrders(db, order),
  ]);
  const requestLines = forThisOrder(allRequestLines, other);
  const needItem = needItemOf(allRequestLines);
  const needLines = lines.map((l) => ({ itemId: needItem(l), recommended: l.recommended, plannedQty: l.planned_qty, pickedQty: l.picked_qty }));
  const requested = (itemId: bigint) => requestLines.filter((l) => l.item_id === itemId).reduce((s, l) => s.plus(l.requested_qty), ZERO);
  const itemIds = [...new Set(requestLines.map((l) => l.item_id))];
  const blockers: PreviewBlocker[] = [];
  let drafts: Draft[];
  if (hasPicking(needLines)) {
    drafts = lines.filter((l) => l.picked_qty.gt(0)).map((l) => ({
      lotId: l.lot_id, locationId: l.location_id, itemId: l.item_id, needItemId: needItem(l), qty: l.picked_qty, recommended: l.recommended,
    }));
    const exhausted = await exhaustedItems(db, { warehouseId: order.warehouse_id, itemIds, pickingOrderId: order.picking_order_id });
    for (const need of itemNeeds(requestLines.map((l) => ({ itemId: l.item_id, requestedQty: l.requested_qty })), needLines, exhausted)) {
      if (!need.fullyPicked) blockers.push({ code: 'PICKING_INCOMPLETE', itemId: Number(need.itemId), remainingQty: need.remainingQty.toNumber() });
    }
    const holds = await db.lot_hold.findMany({ where: { lot_id: { in: drafts.map((d) => d.lotId) }, released_at: null }, orderBy: { held_at: 'desc' } });
    const lotNos = new Map((await db.lot.findMany({ where: { lot_id: { in: holds.map((h) => h.lot_id) } }, select: { lot_id: true, lot_no: true } })).map((l) => [l.lot_id, l.lot_no]));
    for (const lotId of [...new Set(holds.map((h) => h.lot_id))]) {
      blockers.push({ code: 'LOT_HELD', lotNo: lotNos.get(lotId), reasonCode: holds.find((h) => h.lot_id === lotId)?.reason_code });
    }
  } else {
    const allocation = await allocateStock(db, {
      plantId: warehouse.plant_id, warehouseId: order.warehouse_id, wholeLot: true,
      excludeLotIds: await lotsPickedElsewhere(db, order),
      demands: requestLines.filter((l) => l.requested_qty.gt(0)).map((l) => ({ lineNo: l.line_no, itemId: l.item_id, uomId: l.uom_id, qty: l.requested_qty })),
    });
    const recommended = new Set(lines.filter((l) => l.recommended).map((l) => `${l.lot_id}:${l.location_id}`));
    drafts = mergeByLotLocation(allocation.orders.flatMap((o) => o.lines).map((l) => ({
      lotId: l.lotId, locationId: l.locationId, itemId: l.itemId, qty: l.plannedQty, recommended: recommended.has(`${l.lotId}:${l.locationId}`),
    })));
  }
  const items = itemIds.map((itemId) => {
    const issue = drafts.filter((d) => (d.needItemId ?? d.itemId) === itemId).reduce((s, d) => s.plus(d.qty), ZERO);
    return {
      itemId: Number(itemId), requestedQty: requested(itemId).toNumber(), issueQty: issue.toNumber(),
      excessQty: excessOf(issue, requested(itemId)).toNumber(), shortageQty: Prisma.Decimal.max(requested(itemId).minus(issue), ZERO).toNumber(),
    };
  });
  const mode = hasPicking(needLines) ? 'PICKED' : 'UNPICKED';
  return { mode, lots: await lotViews(db, drafts), items, blockers, token: tokenOf(mode, drafts, order.version_no) };
}

/** 다른 열린 지시서가 집은(출고 전) 이 창고의 LOT — 다시 배정에서 뺀다(I-1). */
export async function lotsPickedElsewhere(db: Prisma.TransactionClient, order: Pick<OrderHead, 'picking_order_id' | 'warehouse_id'>): Promise<bigint[]> {
  const rows = await db.$queryRaw<{ lot_id: bigint }[]>`
    SELECT DISTINCT pl.lot_id FROM logistics.picking_line pl
      JOIN logistics.picking_order po ON po.picking_order_id = pl.picking_order_id
     WHERE po.warehouse_id = ${order.warehouse_id} AND po.status_code = 'REGISTERED' AND po.picking_order_id <> ${order.picking_order_id}
       AND pl.picked_qty > COALESCE((SELECT sum(gil.issue_qty) FROM logistics.goods_issue_line gil
             JOIN logistics.goods_issue gi ON gi.goods_issue_id = gil.goods_issue_id
            WHERE gil.picking_line_id = pl.picking_line_id AND gi.status_code = 'POSTED'), 0)`;
  return rows.map((row) => row.lot_id);
}

/**
 * 배정은 잔액 행마다 한 줄이라 같은 (LOT, 위치)에 정상·검사 대기 두 행이 있으면 두 줄이 된다. 집기는 그 위치를 줄 하나(합계)로
 * 집으므로 같은 모양으로 합친다 — 안 합치면 피킹 없는 완료가 집은 뒤 token 대조에서 늘 COMPLETION_CHANGED 다.
 */
function mergeByLotLocation(drafts: Draft[]): Draft[] {
  const merged = new Map<string, Draft>();
  for (const d of drafts) {
    const key = `${d.lotId}:${d.locationId}`;
    const seen = merged.get(key);
    merged.set(key, seen === undefined ? d : { ...seen, qty: seen.qty.plus(d.qty) });
  }
  return [...merged.values()];
}

export function tokenOf(mode: string, drafts: readonly Draft[], version: number): string {
  const body = drafts.map((d) => `${d.lotId}:${d.locationId}:${d.qty.toString()}`).sort().join('|');
  return createHash('sha256').update(`${mode}#${version}#${body}`).digest('hex').slice(0, 32);
}

async function lotViews(db: Prisma.TransactionClient, drafts: readonly Draft[]): Promise<PreviewLot[]> {
  const [lots, locations] = await Promise.all([
    db.lot.findMany({ where: { lot_id: { in: drafts.map((d) => d.lotId) } }, select: { lot_id: true, lot_no: true, item: { select: { item_code: true, item_name: true } }, uom: { select: { uom_code: true } } } }),
    db.location.findMany({ where: { location_id: { in: drafts.map((d) => d.locationId) } }, select: { location_id: true, location_code: true } }),
  ]);
  const lotOf = new Map(lots.map((l) => [l.lot_id, l]));
  const codeOf = new Map(locations.map((l) => [l.location_id, l.location_code]));
  return drafts.map((d) => {
    const lot = lotOf.get(d.lotId);
    return {
      lotId: Number(d.lotId), lotNo: lot?.lot_no ?? '', itemId: Number(d.itemId), itemCode: lot?.item.item_code ?? '', itemName: lot?.item.item_name ?? '',
      locationId: Number(d.locationId), locationCode: codeOf.get(d.locationId) ?? '', qty: d.qty.toNumber(), uomCode: lot?.uom.uom_code ?? '', recommended: d.recommended,
    };
  });
}
