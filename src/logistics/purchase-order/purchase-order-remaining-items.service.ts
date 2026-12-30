import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { PrismaService } from '../../prisma/prisma.service';
import { ShortageView, shortageView } from '../material-readiness/item-shortage';
import { shortagesAfterReceived } from '../putaway-direct/received-not-stocked';
import { CLOSED_ORDER_STATUSES } from './purchase-order-receipt';

export interface RemainingItemsQuery {
  plantId: number;
  supplierId: number;
  purchaseOrderId?: number;
  expectedReceiptDateFrom?: string;
  expectedReceiptDateTo?: string;
  overdueOnly?: boolean;
}

interface RemainingItem {
  itemId: number;
  itemCode: string;
  itemName: string;
  uomId: number;
  uomCode: string;
  remainingQty: number;
}

interface Totals {
  items: RemainingItem[];
  purchaseOrders: { purchaseOrderId: number; remainingItemCount: number }[];
  erpStorageLocationCodes: string[];
}

/** 계약 `PurchaseOrderRemainingItems`. */
export interface RemainingItemsView extends Totals {
  items: (RemainingItem & ShortageView)[];
}

/**
 * 공급사의 남은 발주 라인을 품목 · 단위로 합친다 — PDA 입하 예정(M-01-01). 큰 공급사는 남은 라인이 1만 줄을 넘어
 * 줄을 읽어 오지 않고 DB 에서 더한다. ⚠ 남은 라인의 기준은 라인 목록(`PurchaseOrderLineListService.where`)과 같아야 한다.
 */
@Injectable()
export class PurchaseOrderRemainingItemsService {
  constructor(private readonly prisma: PrismaService) {}

  async get(query: RemainingItemsQuery, now = new Date()): Promise<RemainingItemsView> {
    const [totals] = await this.prisma.$queryRaw<[Totals]>`
      WITH line AS MATERIALIZED (
        SELECT l.purchase_order_id, l.item_id, l.uom_id, l.erp_storage_location_code, l.ordered_qty - l.received_qty AS qty,
               row_number() OVER (ORDER BY o.expected_receipt_date NULLS LAST, o.purchase_order_no, l.line_no, l.purchase_order_line_id) AS seq
          FROM logistics.purchase_order o
          JOIN logistics.purchase_order_line l ON l.purchase_order_id = o.purchase_order_id
         WHERE ${orderWhere(query, now)} AND l.cancelled_at IS NULL AND l.received_qty < l.ordered_qty
      )
      SELECT
        (SELECT coalesce(json_agg(json_build_object(
                  'itemId', t.item_id, 'itemCode', i.item_code, 'itemName', i.item_name,
                  'uomId', t.uom_id, 'uomCode', u.uom_code, 'remainingQty', t.qty) ORDER BY t.seq), '[]')
           FROM (SELECT item_id, uom_id, sum(qty) AS qty, min(seq) AS seq FROM line GROUP BY item_id, uom_id) t
           JOIN mdm.item i ON i.item_id = t.item_id
           JOIN mdm.uom u ON u.uom_id = t.uom_id) AS "items",
        (SELECT coalesce(json_agg(json_build_object('purchaseOrderId', t.purchase_order_id, 'remainingItemCount', t.items) ORDER BY t.seq), '[]')
           FROM (SELECT purchase_order_id, count(DISTINCT (item_id, uom_id)) AS items, min(seq) AS seq FROM line GROUP BY purchase_order_id) t) AS "purchaseOrders",
        (SELECT coalesce(json_agg(DISTINCT erp_storage_location_code), '[]')
           FROM line WHERE erp_storage_location_code IS NOT NULL) AS "erpStorageLocationCodes"`;
    const shortages = await shortagesAfterReceived(this.prisma, BigInt(query.plantId), totals.items.map((item) => BigInt(item.itemId)));
    return { ...totals, items: totals.items.map((item) => ({ ...item, ...shortageView(shortages.get(BigInt(item.itemId))) })) };
  }
}

function orderWhere(query: RemainingItemsQuery, now: Date): Prisma.Sql {
  const { purchaseOrderId, expectedReceiptDateFrom: from, expectedReceiptDateTo: to } = query;
  return Prisma.join([
    Prisma.sql`o.plant_id = ${BigInt(query.plantId)} AND o.supplier_id = ${BigInt(query.supplierId)}`,
    Prisma.sql`o.status_code <> ALL(${CLOSED_ORDER_STATUSES})`,
    ...(purchaseOrderId === undefined ? [] : [Prisma.sql`o.purchase_order_id = ${BigInt(purchaseOrderId)}`]),
    ...(from === undefined ? [] : [Prisma.sql`o.expected_receipt_date >= ${from}::date`]),
    ...(to === undefined ? [] : [Prisma.sql`o.expected_receipt_date <= ${to}::date`]),
    ...(query.overdueOnly === true
      ? [Prisma.sql`o.expected_receipt_date < (SELECT (${now}::timestamptz AT TIME ZONE p.timezone_code)::date FROM mdm.plant p WHERE p.plant_id = o.plant_id)`]
      : []),
  ], ' AND ');
}
