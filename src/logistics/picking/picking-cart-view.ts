import { Prisma } from '@prisma/client';

import type { components } from '../../contracts/logistics';
import { CART_PRINTABLE, CART_QTY, PICKING_CART_TARGET } from '../../core/material-issue/picking-cart';
import { demandWorkOrders } from '../demand-work-orders';

export type PickingCartView = components['schemas']['PickingCart'];

/** 대차 한 줄 — 대차 조회와 합친 라벨 목록이 같이 쓴다. */
export interface CartRow {
  picking_cart_id: bigint; cart_no: number; cart_load_qty: Prisma.Decimal; closed: boolean; void_reason_code: PickingCartView['voidReasonCode'];
  goods_issue_id: bigint | null; goods_issue_no: string | null; changed_at: Date;
  picking_order_id: bigint; picking_order_no: string; request_id: bigint; issue_request_no: string; request_line_id: bigint;
  item_id: bigint; item_code: string; item_name: string; erp_spec: string | null; uom_id: bigint; uom_code: string; qty: Prisma.Decimal; printable: boolean;
  source_warehouse_id: bigint; source_warehouse_code: string; source_warehouse_name: string;
  warehouse_code: string | null; location_code: string | null; system_role_code: 'PUTAWAY_STAGING' | 'WAREHOUSE_WHOLE' | null;
  issue_count: bigint | null; last_issue_seq: number | null; last_outcome: string | null; last_issued_at: Date | null; unprinted: boolean;
}

/** `filter` 는 대차(`c`) · 지시서(`o`) · 나가는 창고(`sw`)를 본다. */
export function cartRowsSql(filter: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`
    SELECT c.picking_cart_id, c.cart_no, r.issue_request_no, c.cart_load_qty, c.closed_at IS NOT NULL AS closed, c.void_reason_code, c.goods_issue_id, gi.goods_issue_no,
           c.updated_at AS changed_at, o.picking_order_id, o.picking_order_no,
           rl.material_issue_request_id AS request_id, rl.material_issue_request_line_id AS request_line_id,
           i.item_id, i.item_code, i.item_name, i.erp_spec, u.uom_id, u.uom_code, ${CART_QTY} AS qty, ${CART_PRINTABLE} AS printable,
           sw.warehouse_id AS source_warehouse_id, sw.warehouse_code AS source_warehouse_code, sw.warehouse_name AS source_warehouse_name,
           w.warehouse_code, loc.location_code, loc.system_role_code,
           p.issue_count, p.last_issue_seq, p.last_outcome, p.last_issued_at,
           (p.issue_count IS NULL OR p.last_outcome IS NOT DISTINCT FROM 'FAILED') AS unprinted
      FROM logistics.picking_cart c
      JOIN logistics.picking_order o ON o.picking_order_id = c.picking_order_id
      JOIN mdm.warehouse sw ON sw.warehouse_id = o.warehouse_id
      JOIN logistics.material_issue_request_line rl ON rl.material_issue_request_line_id = c.material_issue_request_line_id
      JOIN logistics.material_issue_request r ON r.material_issue_request_id = rl.material_issue_request_id
      JOIN mdm.item i ON i.item_id = rl.item_id
      JOIN mdm.uom u ON u.uom_id = rl.uom_id
      LEFT JOIN logistics.goods_issue gi ON gi.goods_issue_id = c.goods_issue_id
      LEFT JOIN mdm.location loc ON loc.location_id = r.destination_location_id
      LEFT JOIN mdm.warehouse w ON w.warehouse_id = loc.warehouse_id
      LEFT JOIN LATERAL (
        SELECT COUNT(*) OVER () AS issue_count, log.issue_seq AS last_issue_seq, log.print_outcome_code AS last_outcome, log.issued_at AS last_issued_at
          FROM app.document_issue_log log
         WHERE log.target_type_code = ${PICKING_CART_TARGET} AND log.target_id = c.picking_cart_id
         ORDER BY log.issued_at DESC, log.document_issue_log_id DESC LIMIT 1
      ) p ON true
     WHERE ${filter}`;
}

/** 받은 id 순서대로. */
export async function cartsById(db: Prisma.TransactionClient, ids: readonly bigint[]): Promise<PickingCartView[]> {
  const rows = await db.$queryRaw<CartRow[]>(cartRowsSql(Prisma.sql`c.picking_cart_id = ANY(${[...ids]}::bigint[])`));
  const views = new Map((await cartViews(db, rows)).map((view) => [BigInt(view.pickingCartId), view]));
  return ids.flatMap((id) => views.get(id) ?? []);
}

export async function cartViews(db: Prisma.TransactionClient, rows: readonly CartRow[]): Promise<PickingCartView[]> {
  if (rows.length === 0) return [];
  const [lots, demand] = await Promise.all([
    db.picking_cart_lot.findMany({
      where: { picking_cart_id: { in: rows.map((row) => row.picking_cart_id) } },
      select: { picking_cart_id: true, qty: true, lot: { select: { lot_id: true, lot_no: true } } }, orderBy: { lot_id: 'asc' },
    }),
    demandWorkOrders(db, rows.map((row) => row.request_id)),
  ]);
  return rows.map((row) => ({
    pickingCartId: Number(row.picking_cart_id),
    cartNo: row.cart_no,
    pickingOrderId: Number(row.picking_order_id),
    pickingOrderNo: row.picking_order_no,
    issueRequestNo: row.issue_request_no,
    statusCode: row.void_reason_code !== null ? 'VOIDED' : row.goods_issue_id !== null ? 'ISSUED' : 'READY',
    voidReasonCode: row.void_reason_code,
    closed: row.closed,
    printable: row.printable,
    item: { itemId: Number(row.item_id), itemCode: row.item_code, itemName: row.item_name, itemSpec: row.erp_spec },
    qty: Number(row.qty),
    cartLoadQty: Number(row.cart_load_qty),
    uomId: Number(row.uom_id),
    uomCode: row.uom_code,
    lots: lots.filter((lot) => lot.picking_cart_id === row.picking_cart_id)
      .map((lot) => ({ lotId: Number(lot.lot.lot_id), lotNo: lot.lot.lot_no, qty: lot.qty.toNumber() })),
    sourceWarehouse: {
      warehouseId: Number(row.source_warehouse_id), warehouseCode: row.source_warehouse_code, warehouseName: row.source_warehouse_name,
    },
    destination: row.warehouse_code === null || row.location_code === null
      ? null : { warehouseCode: row.warehouse_code, locationCode: row.location_code, systemRoleCode: row.system_role_code },
    goodsIssueId: row.goods_issue_id === null ? null : Number(row.goods_issue_id),
    goodsIssueNo: row.goods_issue_no,
    labelIssue: row.issue_count === null || row.last_issued_at === null ? null : {
      issueCount: Number(row.issue_count), lastIssueSeq: row.last_issue_seq ?? 0, lastPrintOutcomeCode: row.last_outcome,
      lastIssuedAt: row.last_issued_at.toISOString(),
    },
    demandWorkOrders: demand.ofLines([{ requestId: row.request_id, requestLineId: row.request_line_id }]),
  }));
}
