import { Prisma } from '@prisma/client';

import { CLOSED_ORDER_STATUSES } from '../purchase-order/purchase-order-receipt';
import { ReplacementLink, linkAwaitingReturns, lockReturnIssues } from './inbound-lot-replacement';
import { AllocationCandidate } from './po-auto-allocate';

type Tx = Prisma.TransactionClient;

export interface LockedForClose {
  inbound_lot_id: bigint;
  inbound_lot_no: string;
  plant_id: bigint;
  supplier_id: bigint;
  item_id: bigint;
  uom_id: bigint;
  status_code: string;
  version_no: number;
  inbound_receipt_line_id: bigint;
}

/** 마감이 읽는 입하 줄 값과 자재 관리 LOT 수. */
export interface CloseFacts {
  receivedQty: Prisma.Decimal;
  inspectionRequired: boolean;
  inboundReceiptId: bigint;
  inboundReceiptNo: string;
  lotCount: number;
}

/** 받기와 같은 (공급사, 품목) 순으로 잠근다 — 순서가 다르면 받기와 서로 막는다. */
export async function lockForClose(tx: Tx, inboundLotIds: readonly bigint[]): Promise<LockedForClose[]> {
  return tx.$queryRaw<LockedForClose[]>`
    SELECT inbound_lot_id, inbound_lot_no, plant_id, supplier_id, item_id, uom_id, status_code, version_no, inbound_receipt_line_id
      FROM trace.inbound_lot
     WHERE inbound_lot_id = ANY(${inboundLotIds}::bigint[])
     ORDER BY supplier_id, item_id, inbound_lot_id
       FOR UPDATE`;
}

/** ⛔ 잠근 «뒤» 다른 문장으로 읽는다 — 잠금과 한 문장이면 기다리는 동안 받기가 더한 수량을 놓친다. */
export async function closeFactsOf(tx: Tx, lots: readonly LockedForClose[]): Promise<Map<bigint, CloseFacts>> {
  const rows = await tx.$queryRaw<(CloseFacts & { inboundLotId: bigint })[]>`
    SELECT il.inbound_lot_id AS "inboundLotId", rl.received_qty AS "receivedQty", rl.inspection_required AS "inspectionRequired",
           r.inbound_receipt_id AS "inboundReceiptId", r.inbound_receipt_no AS "inboundReceiptNo",
           (SELECT count(*) FROM trace.lot l WHERE l.inbound_lot_id = il.inbound_lot_id)::int AS "lotCount"
      FROM trace.inbound_lot il
      JOIN logistics.inbound_receipt_line rl ON rl.inbound_receipt_line_id = il.inbound_receipt_line_id
      JOIN logistics.inbound_receipt r ON r.inbound_receipt_id = rl.inbound_receipt_id
     WHERE il.inbound_lot_id = ANY(${lots.map((lot) => lot.inbound_lot_id)}::bigint[])`;
  return new Map(rows.map(({ inboundLotId, ...facts }) => [inboundLotId, facts]));
}

/**
 * 「교환 대기」 반품이 있는 품목의 입하 LOT 만 교환품으로 잇는다 — 후보 조회가 입하 LOT 마다 한 번이라 대부분을 먼저 거른다.
 * ⛔ P/O 를 잠그기 «앞»에 부른다(`lockReturnIssues`).
 */
export async function linkReplacements(
  tx: Tx, lots: readonly LockedForClose[], facts: ReadonlyMap<bigint, CloseFacts>, by: bigint | null,
): Promise<Map<bigint, ReplacementLink[]>> {
  const links = new Map<bigint, ReplacementLink[]>();
  for (const plantId of [...new Set(lots.map((lot) => lot.plant_id))].sort(ascending)) {
    const own = lots.filter((lot) => lot.plant_id === plantId);
    await lockReturnIssues(tx, plantId);
    const awaiting = await tx.$queryRaw<{ item_id: bigint }[]>`
      SELECT DISTINCT gl.item_id
        FROM logistics.goods_issue gi JOIN logistics.goods_issue_line gl ON gl.goods_issue_id = gi.goods_issue_id
       WHERE gi.issue_type_code = 'SUPPLIER_RETURN' AND gi.status_code = 'POSTED' AND gi.replacement_expected
         AND gi.source_warehouse_id IN (SELECT w.warehouse_id FROM mdm.warehouse w WHERE w.plant_id = ${plantId})
         AND gl.item_id = ANY(${own.map((lot) => lot.item_id)}::bigint[])`;
    const items = new Set(awaiting.map((row) => row.item_id));
    for (const lot of own.filter((row) => items.has(row.item_id))) {
      links.set(lot.inbound_lot_id, await linkAwaitingReturns(tx, lot, (facts.get(lot.inbound_lot_id) as CloseFacts).receivedQty, by));
    }
  }
  return links;
}

/** 입하 LOT 에 받은 자재 관리 LOT 을 만들 때 정한 P/O 라인별 합 — 몫 기록이 없는 LOT(수동·공급사 라벨)은 들지 않는다. */
export async function plannedQtyByLot(tx: Tx, lots: readonly LockedForClose[]): Promise<Map<bigint, Map<bigint, Prisma.Decimal>>> {
  const rows = await tx.$queryRaw<{ inbound_lot_id: bigint; purchase_order_line_id: bigint; qty: Prisma.Decimal }[]>`
    SELECT l.inbound_lot_id, p.purchase_order_line_id, sum(l.initial_qty) AS qty
      FROM trace.lot l JOIN trace.material_lot_po_plan p ON p.lot_id = l.lot_id
     WHERE l.inbound_lot_id = ANY(${lots.map((lot) => lot.inbound_lot_id)}::bigint[])
     GROUP BY l.inbound_lot_id, p.purchase_order_line_id`;
  const planned = new Map<bigint, Map<bigint, Prisma.Decimal>>();
  for (const row of rows) {
    const own = planned.get(row.inbound_lot_id) ?? new Map<bigint, Prisma.Decimal>();
    planned.set(row.inbound_lot_id, own.set(row.purchase_order_line_id, new Prisma.Decimal(row.qty)));
  }
  return planned;
}

/**
 * 후보 P/O 라인(R-22 의 1) — 부모 P/O 를 «먼저» 오름차순 한 문장으로 잠그고 라인을 읽는다(`received_qty` 를 쓰는 모든 경로의 불변식,
 * `inbound-receipt.service.ts` `lockParentsOf`). 입하 중은 (공장·공급사·품목)마다 하나라(`uq_inbound_lot_open`) 라인이 두 입하 LOT 의
 * 후보가 되지 않는다.
 */
export async function lockCandidates(tx: Tx, lots: readonly LockedForClose[]): Promise<Map<bigint, AllocationCandidate[]>> {
  const lotIds = lots.map((lot) => lot.inbound_lot_id);
  const parents = await tx.$queryRaw<{ purchase_order_id: bigint }[]>`
    SELECT po.purchase_order_id
      FROM logistics.purchase_order po
     WHERE po.status_code NOT IN (${Prisma.join(CLOSED_ORDER_STATUSES)})
       AND EXISTS (SELECT 1 FROM logistics.purchase_order_line l
                     JOIN trace.inbound_lot il ON il.item_id = l.item_id AND il.uom_id = l.uom_id
                    WHERE l.purchase_order_id = po.purchase_order_id AND l.cancelled_at IS NULL
                      AND il.inbound_lot_id = ANY(${lotIds}::bigint[])
                      AND il.plant_id = po.plant_id AND il.supplier_id = po.supplier_id)
     ORDER BY po.purchase_order_id
       FOR UPDATE OF po`;
  const candidates = new Map<bigint, AllocationCandidate[]>();
  if (parents.length === 0) return candidates;
  const lines = await tx.$queryRaw<(AllocationCandidate & { inboundLotId: bigint })[]>`
    SELECT il.inbound_lot_id AS "inboundLotId", l.purchase_order_line_id AS "purchaseOrderLineId", l.line_no AS "lineNo",
           po.order_date::text AS "orderDate", po.purchase_order_no AS "purchaseOrderNo",
           l.ordered_qty AS "orderedQty", l.tolerance_over_qty AS "toleranceOverQty", l.received_qty AS "receivedQty"
      FROM logistics.purchase_order po
      JOIN logistics.purchase_order_line l ON l.purchase_order_id = po.purchase_order_id AND l.cancelled_at IS NULL
      JOIN trace.inbound_lot il ON il.plant_id = po.plant_id AND il.supplier_id = po.supplier_id AND il.item_id = l.item_id AND il.uom_id = l.uom_id
     WHERE po.purchase_order_id = ANY(${parents.map((row) => row.purchase_order_id)}::bigint[]) AND il.inbound_lot_id = ANY(${lotIds}::bigint[])`;
  for (const { inboundLotId, ...candidate } of lines) {
    const own = candidates.get(inboundLotId);
    if (own === undefined) candidates.set(inboundLotId, [candidate]);
    else own.push(candidate);
  }
  return candidates;
}

function ascending(left: bigint, right: bigint): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
