import { Prisma } from '@prisma/client';

import type { GoodsIssueRow } from './goods-issue-view';

/** PDA 생산창고 입고 목록 카드(점검 29) — 도착 창고 · 첫 줄 품목 · 품목 수 · LOT 수 · 출고 요청 번호 · W/O 번호. */
export interface GoodsIssueSummary {
  destinationWarehouse: { warehouseId: number; warehouseCode: string; warehouseName: string } | null;
  leadItem: { itemId: number; itemCode: string; itemName: string } | null;
  itemCount: number;
  lotCount: number;
  issueRequestNo: string | null;
  workOrderNo: string | null;
}

type Db = Pick<Prisma.TransactionClient, 'location' | 'goods_issue_line' | 'picking_order' | 'material_issue_request'>;

/** 출고 전표 여럿의 요약을 한 번에 — 목록이 줄마다 lines 를 다시 부르지 않게 한다. */
export async function goodsIssueSummaries(db: Db, rows: readonly GoodsIssueRow[]): Promise<(row: GoodsIssueRow) => GoodsIssueSummary> {
  const locationIds = rows.flatMap((row) => (row.destination_type_code === 'LOCATION' && row.destination_id !== null ? [row.destination_id] : []));
  const pickingOrderIds = rows.flatMap((row) => (row.source_document_type_code === 'PICKING_ORDER' ? [row.source_document_id] : []));
  const [locations, lines, pickingOrders] = await Promise.all([
    locationIds.length === 0 ? [] : db.location.findMany({
      where: { location_id: { in: [...new Set(locationIds)] } },
      select: { location_id: true, warehouse: { select: { warehouse_id: true, warehouse_code: true, warehouse_name: true } } },
    }),
    rows.length === 0 ? [] : db.goods_issue_line.findMany({
      where: { goods_issue_id: { in: rows.map((row) => row.goods_issue_id) } },
      orderBy: [{ goods_issue_id: 'asc' }, { line_no: 'asc' }],
      select: { goods_issue_id: true, item_id: true, lot_id: true, item: { select: { item_code: true, item_name: true } } },
    }),
    pickingOrderIds.length === 0 ? [] : db.picking_order.findMany({
      where: { picking_order_id: { in: [...new Set(pickingOrderIds)] }, source_document_type_code: 'MATERIAL_ISSUE_REQUEST' },
      select: { picking_order_id: true, source_document_id: true },
    }),
  ]);
  const requests = pickingOrders.length === 0 ? [] : await db.material_issue_request.findMany({
    where: { material_issue_request_id: { in: [...new Set(pickingOrders.map((order) => order.source_document_id))] } },
    select: { material_issue_request_id: true, issue_request_no: true, work_order: { select: { work_order_no: true } } },
  });

  const warehouseOf = new Map(locations.map((location) => [location.location_id, location.warehouse]));
  const requestOf = new Map(requests.map((request) => [request.material_issue_request_id, request]));
  const requestOfOrder = new Map(pickingOrders.map((order) => [order.picking_order_id, requestOf.get(order.source_document_id)]));
  const linesOf = new Map<bigint, typeof lines>();
  for (const line of lines) linesOf.set(line.goods_issue_id, [...(linesOf.get(line.goods_issue_id) ?? []), line]);

  return (row) => {
    const warehouse = row.destination_type_code === 'LOCATION' && row.destination_id !== null ? warehouseOf.get(row.destination_id) : undefined;
    const own = linesOf.get(row.goods_issue_id) ?? [];
    const lead = own[0];
    const request = row.source_document_type_code === 'PICKING_ORDER' ? requestOfOrder.get(row.source_document_id) : undefined;
    return {
      destinationWarehouse: warehouse === undefined
        ? null
        : { warehouseId: Number(warehouse.warehouse_id), warehouseCode: warehouse.warehouse_code, warehouseName: warehouse.warehouse_name },
      leadItem: lead === undefined ? null : { itemId: Number(lead.item_id), itemCode: lead.item.item_code, itemName: lead.item.item_name },
      itemCount: new Set(own.map((line) => line.item_id)).size,
      lotCount: new Set(own.map((line) => line.lot_id)).size,
      issueRequestNo: request?.issue_request_no ?? null,
      workOrderNo: request?.work_order?.work_order_no ?? null,
    };
  };
}
