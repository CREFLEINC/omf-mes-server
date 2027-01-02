import { Prisma } from '@prisma/client';

import { DemandWorkOrderView, demandWorkOrdersByPickingLine } from '../demand-work-orders';
import type { GoodsIssueRow } from './goods-issue-view';

/** PDA 생산창고 입고 목록 카드(점검 29) — 도착 창고 · 첫 줄 품목 · 품목 수 · LOT 수 · 출고 요청 번호 · W/O 번호. */
export interface GoodsIssueSummary {
  destinationWarehouse: { warehouseId: number; warehouseCode: string; warehouseName: string } | null;
  leadItem: { itemId: number; itemCode: string; itemName: string } | null;
  itemCount: number;
  lotCount: number;
  issueRequestNo: string | null;
  workOrderNo: string | null;
  /** 이 출고에 실린 줄의 자재를 쓸 W/O — 나눠 낸 요청은 출고마다 다르다. 취소한 출고는 피킹 줄 연결이 지워져 빈 목록이다. */
  demandWorkOrders: DemandWorkOrderView[];
  /** 공급사 반품만 — 반품 처분의 구분(반품만 · 교환 · 공급처 재작업). 처분 없이 낸 반품 · 구분을 안 적은 처분이면 null. */
  returnPlanCode: string | null;
  /** 공급사 반품만 — 교환품으로 다시 들어온 수량(입하 LOT 의 교환품 표시 합). */
  replacedQty: number;
  /** 등록해 둔 출고를 확정한 사람 — PDA 면 작업자, 관리웹이면 사용자. */
  postedByName: string | null;
  /** 이 출고로 내보낸 대차 — 취소가 끝나면 대차가 풀려 null 이다. */
  pickingCart: { pickingCartId: number; cartNo: number } | null;
  /** 실제로 내보낸 사람 — 나중에 확정했으면 확정한 사람, 등록과 함께 확정했으면 PDA 작업자나 등록한 사용자. 안 나갔거나 기록이 없으면 null. */
  issuedByName: string | null;
  /** 취소 기록 — 취소가 끝난 출고에만. 출하 취소로 함께 취소된 출고는 기록이 없어 셋 다 null 이다. */
  cancelledAt: string | null;
  /** PDA 면 작업자, 관리웹이면 취소한(결재를 거쳤으면 승인 뒤 실행한) 사용자. */
  cancelledByName: string | null;
  cancelReason: string | null;
  /** 도착지가 거래처 · 폐기 업체일 때의 이름 — 자체 폐기(도착지 없음)와 위치 도착은 null. */
  destinationPartnerName: string | null;
}

const PARTNER_DESTINATION_TYPES = ['PARTNER', 'DISPOSAL_SITE'];

type Db = Pick<Prisma.TransactionClient, 'location' | 'goods_issue_line' | 'picking_order' | 'material_issue_request' | 'disposition_decision' | 'inbound_lot_replacement' | 'app_user' | 'worker' | 'partner'
  | 'picking_cart' | 'audit_event' | 'document_cancellation' | 'picking_line' | 'material_issue_request_line_demand' | 'work_order'>;

/** 출고 전표 여럿의 요약을 한 번에 — 목록이 줄마다 lines 를 다시 부르지 않게 한다. */
export async function goodsIssueSummaries(db: Db, rows: readonly GoodsIssueRow[]): Promise<(row: GoodsIssueRow) => GoodsIssueSummary> {
  const locationIds = rows.flatMap((row) => (row.destination_type_code === 'LOCATION' && row.destination_id !== null ? [row.destination_id] : []));
  const pickingOrderIds = rows.flatMap((row) => (row.source_document_type_code === 'PICKING_ORDER' ? [row.source_document_id] : []));
  const cancelledIds = rows.flatMap((row) => (row.status_code === 'CANCELLED' ? [row.goods_issue_id] : []));
  const [locations, lines, pickingOrders, carts, audits, cancellations] = await Promise.all([
    locationIds.length === 0 ? [] : db.location.findMany({
      where: { location_id: { in: [...new Set(locationIds)] } },
      select: { location_id: true, warehouse: { select: { warehouse_id: true, warehouse_code: true, warehouse_name: true } } },
    }),
    rows.length === 0 ? [] : db.goods_issue_line.findMany({
      where: { goods_issue_id: { in: rows.map((row) => row.goods_issue_id) } },
      orderBy: [{ goods_issue_id: 'asc' }, { line_no: 'asc' }],
      select: { goods_issue_id: true, item_id: true, lot_id: true, picking_line_id: true, inventory_transaction_line_id: true, item: { select: { item_code: true, item_name: true } } },
    }),
    pickingOrderIds.length === 0 ? [] : db.picking_order.findMany({
      where: { picking_order_id: { in: [...new Set(pickingOrderIds)] }, source_document_type_code: 'MATERIAL_ISSUE_REQUEST' },
      select: { picking_order_id: true, source_document_id: true },
    }),
    pickingOrderIds.length === 0 ? [] : db.picking_cart.findMany({
      where: { goods_issue_id: { in: rows.map((row) => row.goods_issue_id) } }, select: { goods_issue_id: true, picking_cart_id: true, cart_no: true },
    }),
    // 단말이 만든 출고는 전표에 작업자 칸이 없고 감사 기록에만 남는다.
    rows.length === 0 ? [] : db.audit_event.findMany({
      where: { target_type_code: 'GOODS_ISSUE', target_id: { in: rows.map((row) => row.goods_issue_id) }, event_type_code: 'CREATE', terminal_id: { not: null } },
      select: { target_id: true, after_value: true },
    }),
    cancelledIds.length === 0 ? [] : db.document_cancellation.findMany({
      where: { document_type_code: 'GOODS_ISSUE', document_id: { in: cancelledIds } },
      select: { document_id: true, cancelled_at: true, reason_detail: true, app_user: { select: { user_name: true } }, worker: { select: { worker_name: true } } },
    }),
  ]);
  const requests = pickingOrders.length === 0 ? [] : await db.material_issue_request.findMany({
    where: { material_issue_request_id: { in: [...new Set(pickingOrders.map((order) => order.source_document_id))] } },
    select: { material_issue_request_id: true, issue_request_no: true, work_order: { select: { work_order_no: true } } },
  });

  const demandOf = await demandWorkOrdersByPickingLine(db, lines.flatMap((line) => line.picking_line_id ?? []));

  // 공급사 반품이 없는 목록(대부분)은 아래 두 조회를 하지 않는다.
  const returns = rows.filter((row) => row.issue_type_code === 'SUPPLIER_RETURN');
  const decisionIds = returns.flatMap((row) => (row.source_document_type_code === 'DISPOSITION_DECISION' ? [row.source_document_id] : []));
  const [decisions, replaced] = await Promise.all([
    decisionIds.length === 0 ? [] : db.disposition_decision.findMany({
      where: { disposition_decision_id: { in: [...new Set(decisionIds)] } }, select: { disposition_decision_id: true, return_plan_code: true },
    }),
    returns.length === 0 ? [] : db.inbound_lot_replacement.groupBy({
      by: ['goods_issue_id'], where: { goods_issue_id: { in: returns.map((row) => row.goods_issue_id) } }, _sum: { replaced_qty: true },
    }),
  ]);
  const planOf = new Map(decisions.map((decision) => [decision.disposition_decision_id, decision.return_plan_code]));
  const cartOf = new Map(carts.map((cart) => [cart.goods_issue_id, { pickingCartId: Number(cart.picking_cart_id), cartNo: cart.cart_no }]));
  const cancellationOf = new Map(cancellations.map((cancellation) => [cancellation.document_id, cancellation]));
  const creatorOf = new Map(audits.map((audit) => [audit.target_id, BigInt((audit.after_value as { workerId: string }).workerId)]));
  const userIds = rows.flatMap((row) => [row.posted_by, row.created_by].filter((id) => id != null));
  const workerIds = [...creatorOf.values(), ...rows.flatMap((row) => row.posted_worker_id ?? [])];
  const [users, workers] = await Promise.all([
    userIds.length === 0 ? [] : db.app_user.findMany({ where: { app_user_id: { in: [...new Set(userIds)] } }, select: { app_user_id: true, user_name: true } }),
    workerIds.length === 0 ? [] : db.worker.findMany({ where: { worker_id: { in: [...new Set(workerIds)] } }, select: { worker_id: true, worker_name: true } }),
  ]);
  const userNameOf = new Map(users.map((user) => [user.app_user_id, user.user_name]));
  // `PARTNER` · `DISPOSAL_SITE` 는 같은 거래처 표를 가리킨다(`goods-issue-rules.ts`).
  const partnerIdOf = (row: GoodsIssueRow): bigint | null =>
    row.destination_id !== null && PARTNER_DESTINATION_TYPES.includes(row.destination_type_code ?? '') ? row.destination_id : null;
  const partnerIds = rows.flatMap((row) => partnerIdOf(row) ?? []);
  const partners = partnerIds.length === 0 ? [] : await db.partner.findMany({ where: { partner_id: { in: [...new Set(partnerIds)] } }, select: { partner_id: true, partner_name: true } });
  const partnerNameOf = new Map(partners.map((partner) => [partner.partner_id, partner.partner_name]));
  const workerNameOf = new Map(workers.map((worker) => [worker.worker_id, worker.worker_name]));
  const nameOf = (workerId: bigint | null | undefined, userId: bigint | null): string | null =>
    (workerId == null ? undefined : workerNameOf.get(workerId)) ?? (userId == null ? undefined : userNameOf.get(userId)) ?? null;
  const replacedOf = new Map(replaced.map((row) => [row.goods_issue_id, Number(row._sum.replaced_qty ?? 0)]));

  const warehouseOf = new Map(locations.map((location) => [location.location_id, location.warehouse]));
  const requestOf = new Map(requests.map((request) => [request.material_issue_request_id, request]));
  const requestOfOrder = new Map(pickingOrders.map((order) => [order.picking_order_id, requestOf.get(order.source_document_id)]));
  const linesOf = new Map<bigint, typeof lines>();
  for (const line of lines) linesOf.set(line.goods_issue_id, [...(linesOf.get(line.goods_issue_id) ?? []), line]);

  return (row) => {
    const warehouse = row.destination_type_code === 'LOCATION' && row.destination_id !== null ? warehouseOf.get(row.destination_id) : undefined;
    const own = linesOf.get(row.goods_issue_id) ?? [];
    const lead = own[0];
    const postedByName = nameOf(row.posted_worker_id, row.posted_by);
    // 확정 전에 취소한 출고는 원장 줄이 없다.
    const issued = row.status_code === 'POSTED' || own.some((line) => line.inventory_transaction_line_id !== null);
    const cancellation = cancellationOf.get(row.goods_issue_id);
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
      demandWorkOrders: demandOf(own.flatMap((line) => line.picking_line_id ?? [])),
      returnPlanCode: row.source_document_type_code === 'DISPOSITION_DECISION' ? planOf.get(row.source_document_id) ?? null : null,
      replacedQty: replacedOf.get(row.goods_issue_id) ?? 0,
      postedByName,
      pickingCart: cartOf.get(row.goods_issue_id) ?? null,
      issuedByName: row.posted_at != null ? postedByName : issued ? nameOf(creatorOf.get(row.goods_issue_id), row.created_by) : null,
      cancelledAt: cancellation?.cancelled_at.toISOString() ?? null,
      cancelledByName: cancellation?.worker?.worker_name ?? cancellation?.app_user?.user_name ?? null,
      cancelReason: cancellation?.reason_detail ?? null,
      destinationPartnerName: partnerNameOf.get(partnerIdOf(row) ?? -1n) ?? null,
    };
  };
}
