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
  const [lines, counts] = await Promise.all([
    tx.inbound_receipt_line.findMany({
      where: { inbound_receipt_line_id: { in: lots.map((lot) => lot.inbound_receipt_line_id) } },
      select: {
        inbound_receipt_line_id: true, received_qty: true, inspection_required: true,
        inbound_receipt: { select: { inbound_receipt_id: true, inbound_receipt_no: true } },
      },
    }),
    tx.lot.groupBy({ by: ['inbound_lot_id'], where: { inbound_lot_id: { in: lots.map((lot) => lot.inbound_lot_id) } }, _count: { _all: true } }),
  ]);
  const lineOf = new Map(lines.map((line) => [line.inbound_receipt_line_id, line]));
  const countOf = new Map(counts.map((row) => [row.inbound_lot_id, row._count._all]));
  return new Map(lots.map((lot) => {
    const line = lineOf.get(lot.inbound_receipt_line_id);
    if (line === undefined) throw new Error(`입하 LOT ${String(lot.inbound_lot_id)} 의 입하 줄이 없다`);
    return [lot.inbound_lot_id, {
      receivedQty: line.received_qty, inspectionRequired: line.inspection_required,
      inboundReceiptId: line.inbound_receipt.inbound_receipt_id, inboundReceiptNo: line.inbound_receipt.inbound_receipt_no,
      lotCount: countOf.get(lot.inbound_lot_id) ?? 0,
    }];
  }));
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
  const parents = await tx.$queryRaw<{ purchase_order_id: bigint }[]>`
    SELECT po.purchase_order_id
      FROM logistics.purchase_order po
     WHERE po.status_code NOT IN (${Prisma.join(CLOSED_ORDER_STATUSES)})
       AND EXISTS (SELECT 1 FROM logistics.purchase_order_line l
                     JOIN trace.inbound_lot il ON il.item_id = l.item_id AND il.uom_id = l.uom_id
                    WHERE l.purchase_order_id = po.purchase_order_id AND l.cancelled_at IS NULL
                      AND il.inbound_lot_id = ANY(${lots.map((lot) => lot.inbound_lot_id)}::bigint[])
                      AND il.plant_id = po.plant_id AND il.supplier_id = po.supplier_id)
     ORDER BY po.purchase_order_id
       FOR UPDATE OF po`;
  const candidates = new Map<bigint, AllocationCandidate[]>();
  if (parents.length === 0) return candidates;
  const lines = await tx.purchase_order_line.findMany({
    where: {
      purchase_order_id: { in: parents.map((row) => row.purchase_order_id) },
      item_id: { in: lots.map((lot) => lot.item_id) }, cancelled_at: null,
    },
    select: {
      purchase_order_line_id: true, line_no: true, ordered_qty: true, tolerance_over_qty: true, received_qty: true, item_id: true, uom_id: true,
      purchase_order: { select: { order_date: true, purchase_order_no: true, plant_id: true, supplier_id: true } },
    },
  });
  const lotOf = new Map(lots.map((lot) => [[lot.plant_id, lot.supplier_id, lot.item_id, lot.uom_id].join(':'), lot.inbound_lot_id]));
  for (const row of lines) {
    const po = row.purchase_order;
    const lotId = lotOf.get([po.plant_id, po.supplier_id, row.item_id, row.uom_id].join(':'));
    if (lotId === undefined) continue;
    candidates.set(lotId, [...(candidates.get(lotId) ?? []), {
      purchaseOrderLineId: row.purchase_order_line_id, lineNo: row.line_no,
      orderDate: po.order_date.toISOString().slice(0, 10), purchaseOrderNo: po.purchase_order_no,
      orderedQty: row.ordered_qty, toleranceOverQty: row.tolerance_over_qty, receivedQty: row.received_qty,
    }]);
  }
  return candidates;
}

function ascending(left: bigint, right: bigint): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
