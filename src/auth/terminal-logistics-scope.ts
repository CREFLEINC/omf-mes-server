import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Request } from 'express';

import { ContractException, ERROR_CODE } from '../common/errors';
import { isProductionWarehouse } from '../core/material-issue/production-warehouse';
import {
  lineInTerminalScopeWhere,
  plantBusinessUnit,
  requestInBusinessUnitWhere,
} from '../logistics/shipment-request/shipment-request-scope';
import { PrismaService } from '../prisma/prisma.service';
import { TerminalContext } from './terminal-context';
import { currentSession } from './session-resolver.service';

type TerminalType = 'POP' | 'MOBILE';
const ATTACHED_WORKER = Symbol('terminalLogisticsWorker');
export function currentTerminalLogisticsWorkerId(request: Request): bigint | undefined {
  return (request as Request & { [ATTACHED_WORKER]?: bigint })[ATTACHED_WORKER];
}
export function logisticsAppUserId(request: Request): number {
  const session = currentSession(request);
  if (session) return session.userId;
  throw denied();
}

/** Contract operation keys reached by the POP and mobile clients. */
export const TERMINAL_LOGISTICS_OPERATIONS: Readonly<Record<string, readonly TerminalType[]>> = {
  // ⭐ POP 을 더한다 — P-01-02(출고 QR 발행)가 출고번호로 전표를 찾아 들어간다(사용자 결정 U3).
  //    공장 강제는 컨트롤러가 단말의 `plantId` 를 목록 질의에 넘겨 이미 걸린다.
  'GET /logistics/goods-issues': ['POP', 'MOBILE'],
  'GET /logistics/goods-issues/{goodsIssueId}': ['POP'],
  'GET /logistics/goods-issues/{goodsIssueId}/lines': ['POP', 'MOBILE'],
  'GET /logistics/inbound-receipt-lines/{inboundReceiptLineId}/variances': ['MOBILE'],
  // 입하 LOT 조회·받기·해제·공급사 LOT·마감·마감 취소(피처 005 §2·§3) — PDA M-01-01·M-01-03.
  'GET /logistics/inbound-lots': ['MOBILE'],
  'GET /logistics/inbound-lots/{inboundLotId}': ['MOBILE'],
  'POST /logistics/inbound-lots:receive': ['MOBILE'],
  'POST /logistics/inbound-lots/{inboundLotId}:unregister-lots': ['MOBILE'],
  'POST /logistics/inbound-lots/{inboundLotId}:close-receipt': ['MOBILE'],
  'POST /logistics/inbound-lots/{inboundLotId}:reopen-receipt': ['MOBILE'],
  'PATCH /logistics/inbound-lots/{inboundLotId}/lots/supplier-lot-no': ['MOBILE'],
  'GET /logistics/inbound-receipts': ['POP', 'MOBILE'],
  'GET /logistics/inbound-receipts/{inboundReceiptId}/lines': ['POP', 'MOBILE'],
  // 생산 창고 PDA 자재 요청(사용자 결정 2026-12-25) — 요청하기 전에 자기 창고로 오는 요청과 자재 창고에서 보낼 수 있는 양을 본다.
  'GET /logistics/material-issue-requests': ['MOBILE'],
  'GET /logistics/material-issue-requests/free-stock': ['MOBILE'],
  'GET /logistics/material-issue-requests/{materialIssueRequestId}': ['MOBILE'],
  // POP 은 창고가 지정된 단말만 — 창고 POP 홈이 그 창고의 열린 출고 요청을 보인다(omf-mes-client#2758 · 사용자 결정 2026-12-25).
  'GET /logistics/picking-orders': ['POP', 'MOBILE'],
  // POP 은 창고 POP 「출고 요청」 탭(P-06-05)이 요청 하나를 펼쳐 본다 — 읽기만, 목록과 같은 범위(사용자 결정 2026-12-25).
  'GET /logistics/picking-orders/{pickingOrderId}': ['POP', 'MOBILE'],
  // PDA 입하가 공급사의 남은 품목을 품목 코드·이름째 읽는다(사용자 결정 2026-12-25) — 발주 목록처럼 공장으로만 거르고 단말 창고는 보지 않는다.
  'GET /logistics/purchase-order-lines': ['MOBILE'],
  'GET /logistics/purchase-orders': ['MOBILE'],
  'GET /logistics/purchase-orders/{purchaseOrderId}': ['MOBILE'],
  'GET /logistics/putaway-tasks': ['MOBILE'],
  'GET /logistics/putaway-tasks/{putawayTaskId}': ['MOBILE'],
  // 지시 없는 적치(피처 009) — LOT 은 단말 공장으로 서비스가 판정한다(다른 공장 LOT 은 이유 OTHER_PLANT 로 답한다).
  'GET /logistics/putaway-pending-lots': ['MOBILE'],
  'GET /logistics/putaway-pending-lots:lookup': ['MOBILE'],
  'GET /logistics/putaway-pending-lots/{lotId}/location-check': ['MOBILE'],
  'POST /logistics/putaway-pending-lots/{lotId}:putaway': ['MOBILE'],
  'POST /logistics/putaway-pending-lots/{lotId}:putaway-temporary': ['MOBILE'],
  // 적치 기록(피처 011 · M-01-14) — 결과는 서비스가 단말 공장·단말·사번 작업자로 좁힌다. 질의에 id 가 없다.
  'GET /logistics/putaway-records': ['MOBILE'],
  // POP 출하 완료 찾기(P-04-07 · 피처 010)도 같은 목록을 쓴다 — 공장은 컨트롤러가 단말 공장으로 건다.
  'GET /logistics/shipment-requests': ['MOBILE', 'POP'],
  'GET /logistics/shipment-requests:lookup': ['POP', 'MOBILE'],
  // POP OQC 판정(P-04-06)의 머리·피킹 LOT 몫 — 단말 공장 지시서만(피처 010 검증 1회차).
  'GET /logistics/shipment-requests/{shipmentRequestId}': ['POP'],
  'POST /logistics/shipment-requests/{shipmentRequestId}:complete': ['POP'],
  'GET /logistics/shipments': ['POP'],
  'GET /logistics/shipments/{shipmentId}': ['POP'],
  'GET /logistics/shopfloor-receipts': ['POP', 'MOBILE'],
  'GET /logistics/shopfloor-receipts/{shopfloorReceiptId}': ['POP'],
  'GET /logistics/stock-transfers': ['MOBILE'],
  'GET /logistics/stock-transfers/{stockTransferId}/lines': ['MOBILE'],
  // 창고 간 수불(관리웹 W-02-12) 조회 — 창고 POP 재고 조회(P-06-02)에서도 본다. 조회만, 창고가 지정된 POP 만(사용자 결정 2026-12-25).
  'GET /logistics/warehouse-movements': ['POP'],
  'GET /logistics/warehouse-movements/{itemId}': ['POP'],
  'GET /logistics/warehouse-movement-documents': ['POP'],
  'POST /logistics/goods-issues': ['MOBILE'],
  'POST /logistics/goods-issues/{goodsIssueId}:cancel': ['MOBILE'],
  'POST /logistics/goods-issues/{goodsIssueId}:scan-post': ['MOBILE'],
  'POST /logistics/goods-receipts': ['MOBILE'],
  'POST /logistics/inbound-receipt-lines/{inboundReceiptLineId}/variances': ['MOBILE'],
  'POST /logistics/inbound-receipts': ['MOBILE'],
  'POST /logistics/inbound-receipts:split': ['MOBILE'],
  'POST /logistics/inbound-receipts:per-line': ['MOBILE'],
  'POST /logistics/picking-orders/{pickingOrderId}/lines/{pickingLineId}:pick': ['MOBILE'],
  'POST /logistics/picking-orders/{pickingOrderId}/lines/{pickingLineId}:unpick-lots': ['MOBILE'],
  'POST /logistics/picking-orders/{pickingOrderId}:pick-item': ['MOBILE'],
  // 생산창고 출고(피처 021 · M-01-16) — 통째 지시서 LOT 집기·집기 취소. 지시서는 단말 공장의 것만.
  'POST /logistics/picking-orders/{pickingOrderId}:pick-lot': ['MOBILE'],
  'POST /logistics/picking-orders/{pickingOrderId}:unpick-lot': ['MOBILE'],
  'GET /logistics/picking-orders/{pickingOrderId}/completion-preview': ['MOBILE'],
  'POST /logistics/picking-orders/{pickingOrderId}:complete': ['MOBILE'],
  'POST /logistics/putaway-tasks/{putawayTaskId}:complete': ['MOBILE'],
  'POST /logistics/putaway-tasks/{putawayTaskId}:complete-temporary': ['MOBILE'],
  'POST /logistics/recycle-entries': ['MOBILE'],
  // 생산 창고 PDA 의 자재 요청(사용자 결정 2026-12-25) — 재고 조회에서 모자란 자재를 자재 창고에 바로 요청한다.
  'POST /logistics/replenishment-requests': ['MOBILE'],
  'POST /logistics/material-issue-requests/{materialIssueRequestId}:cancel': ['MOBILE'],
  'POST /logistics/shipment-requests/{shipmentRequestId}/lines/{shipmentRequestLineId}:pick': ['MOBILE'],
  // 출하 공정 단순화(피처 010) — PDA LOT 통째 피킹. 소유는 지시서 이행 공장 = 단말 공장.
  'POST /logistics/shipment-requests/{shipmentRequestId}/lines/{shipmentRequestLineId}:pick-lot': ['MOBILE'],
  'POST /logistics/shipment-request-lots/{shipmentRequestLotId}:replace': ['MOBILE'],
  'POST /logistics/shipment-request-lots/{shipmentRequestLotId}:unpick': ['MOBILE'],
  'PUT /logistics/shipment-request-lots/{shipmentRequestLotId}/management-code': ['MOBILE'],
  'POST /logistics/shopfloor-receipts': ['MOBILE'],
  // 잘못 확정한 수령을 받은 창고의 PDA 가 결재 없이 취소한다(사용자 결정 2026-12-25 · PDA 출고 취소와 같은 기준).
  'POST /logistics/shopfloor-receipts/{shopfloorReceiptId}:cancel': ['MOBILE'],
  'POST /logistics/stock-transfers': ['MOBILE'],
  'POST /logistics/stock-transfers/{stockTransferId}:arrive': ['MOBILE'],
  // 받기 전에 잘못 보낸 이동을 보낸 창고의 PDA 가 결재 없이 취소한다(사용자 결정 2026-12-25 · PDA 출고 취소와 같은 기준).
  'POST /logistics/stock-transfers/{stockTransferId}:cancel': ['MOBILE'],
  // 같은 창고 안 위치 이동(M-01-10) — PDA 는 «자기에게 지정된 창고» 안에서만 옮긴다(사용자 결정 2026-12-09).
  'POST /logistics/location-moves': ['MOBILE'],
  // 생산 LOT 수량 분리(피처 013) — 공장은 서비스가 단말 공장으로 건다(다른 공장 LOT 은 404). 본문 lotId·locationId 는 아래 본문 검사.
  'GET /logistics/product-lot-splits:lookup': ['POP'],
  'POST /logistics/product-lot-splits': ['POP'],
  'GET /logistics/product-lot-splits': ['POP', 'MOBILE'],
  'POST /logistics/product-lot-splits/{productLotSplitId}:confirm': ['MOBILE'],
};

export async function assertTerminalLogisticsScope(
  prisma: PrismaService, request: Request, key: string, terminal: TerminalContext,
): Promise<void> {
  if (!TERMINAL_LOGISTICS_OPERATIONS[key]?.includes(terminal.terminalTypeCode as TerminalType)) throw denied();
  const plant = terminal.plantId;
  const q = request.query as Record<string, unknown>;
  const b = object(request.body);
  const p = request.params;
  const check = async (row: unknown) => { if (!row) throw denied(); };
  const warehouse = async (v: unknown) => check(await prisma.warehouse.findFirst({ where: { warehouse_id: id(v), plant_id: plant }, select: { warehouse_id: true } }));
  const location = async (v: unknown) => check(await prisma.location.findFirst({ where: { location_id: id(v), warehouse: { plant_id: plant } }, select: { location_id: true } }));
  const lot = async (v: unknown) => check(await prisma.lot.findFirst({ where: { lot_id: id(v), plant_id: plant }, select: { lot_id: true } }));
  const worker = async (v: unknown) => check(await prisma.worker.findFirst({ where: { worker_id: id(v), plant_id: plant, is_active: true }, select: { worker_id: true } }));
  const workerNo = async () => {
    const row = await prisma.worker.findFirst({ where: { worker_no: request.header('X-Worker-No') || '', plant_id: plant, is_active: true }, select: { worker_id: true } });
    if (!row) throw denied();
    Object.defineProperty(request, ATTACHED_WORKER, { value: row.worker_id, configurable: true });
  };
  const issue = async (v: unknown) => check(await prisma.goods_issue.findFirst({ where: { goods_issue_id: id(v), warehouse: { plant_id: plant } }, select: { goods_issue_id: true } }));
  const inbound = async (v: unknown) => check(await prisma.inbound_receipt.findFirst({ where: { inbound_receipt_id: id(v), plant_id: plant }, select: { inbound_receipt_id: true } }));
  const inboundLot = async (v: unknown) => check(await prisma.inbound_lot.findFirst({ where: { inbound_lot_id: id(v), plant_id: plant }, select: { inbound_lot_id: true } }));
  const inboundLine = async (v: unknown) => check(await prisma.inbound_receipt_line.findFirst({ where: { inbound_receipt_line_id: id(v), inbound_receipt: { plant_id: plant } }, select: { inbound_receipt_line_id: true } }));
  const pickOrder = async (v: unknown) => check(await prisma.picking_order.findFirst({ where: { picking_order_id: id(v), warehouse: { plant_id: plant } }, select: { picking_order_id: true } }));
  // 창고 보충 수령 원천(피처 004)은 입고 전표가 없다 — 출발 위치 창고의 공장으로 본다.
  const putaway = async (v: unknown) => check(await prisma.putaway_task.findFirst({ where: { putaway_task_id: id(v), OR: [
    { goods_receipt_line: { goods_receipt: { plant_id: plant } } },
    { goods_receipt_line_id: null, location_putaway_task_from_location_idTolocation: { warehouse: { plant_id: plant } } },
  ] }, select: { putaway_task_id: true } }));
  // 창고 없는 POP 완료 출하(피처 012 R-5)는 목록(`shipmentWhereSql`)처럼 출고 전표 창고로 본다 — 창고 지정 단말은 그 창고의 전표만.
  const shipment = async (v: unknown) => check(
    await prisma.shipment.findFirst({ where: { shipment_id: id(v), warehouse: { plant_id: plant } }, select: { shipment_id: true } })
    ?? await prisma.goods_issue.findFirst({
      where: { source_document_type_code: 'SHIPMENT', source_document_id: id(v), warehouse: { plant_id: plant }, ...(terminal.warehouseId == null ? {} : { source_warehouse_id: terminal.warehouseId }) },
      select: { goods_issue_id: true },
    }));
  // 지시서 범위(피처 012 R-2) — 피킹은 줄 범위(줄 창고의 공장·단말 창고, 옛 줄은 이행 공장), POP 은 사업부 범위.
  const lineScope = lineInTerminalScopeWhere({ plantId: plant, warehouseId: terminal.warehouseId ?? null });
  const pickableLine = async (requestId: unknown, lineId: unknown) => check(await prisma.shipment_request_line.findFirst({
    where: { AND: [{ shipment_request_line_id: id(lineId), shipment_request_id: id(requestId) }, lineScope] }, select: { shipment_request_line_id: true },
  }));
  const businessUnitRequest = async (v: unknown) => check(await prisma.shipment_request.findFirst({
    where: { AND: [{ shipment_request_id: id(v) }, requestInBusinessUnitWhere(plant, await plantBusinessUnit(prisma, plant))] },
    select: { shipment_request_id: true },
  }));
  // 재고 이동의 도착은 «도착» 창고 기준이다 — 다른 공장에서 보낸 이동도 받는다(공장간 이동 · 사용자 결정 2026-12-24).
  // 창고가 지정된 단말은 다른 공장에서 온 것이면 자기 창고로 온 것만 받는다(PDA 는 자기 창고 재고만 · 2026-12-09).
  const fromOwnPlant = { warehouse_stock_transfer_from_warehouse_idTowarehouse: { plant_id: plant } };
  const toOwnPlant = { warehouse_stock_transfer_to_warehouse_idTowarehouse: { plant_id: plant } };
  const arrivable: Prisma.stock_transferWhereInput = {
    ...toOwnPlant, ...(terminal.warehouseId == null ? {} : { OR: [fromOwnPlant, { to_warehouse_id: terminal.warehouseId }] }),
  };
  const transfer = async (v: unknown) => check(await prisma.stock_transfer.findFirst({ where: { stock_transfer_id: id(v), ...arrivable }, select: { stock_transfer_id: true } }));
  // 줄 조회는 보낸 쪽 · 받는 쪽 공장 모두 본다.
  const transferVisible = async (v: unknown) => check(await prisma.stock_transfer.findFirst({ where: { stock_transfer_id: id(v), OR: [fromOwnPlant, toOwnPlant] }, select: { stock_transfer_id: true } }));
  const workOrder = async (v: unknown) => check(await prisma.work_order.findFirst({ where: { work_order_id: id(v), production_line: { plant_id: plant } }, select: { work_order_id: true } }));
  const purchaseOrderLine = async (v: unknown) => check(await prisma.purchase_order_line.findFirst({ where: { purchase_order_line_id: id(v), purchase_order: { plant_id: plant } }, select: { purchase_order_line_id: true } }));
  const goodsReceiptLine = async (v: unknown) => check(await prisma.goods_receipt_line.findFirst({ where: { goods_receipt_line_id: id(v), goods_receipt: { plant_id: plant } }, select: { goods_receipt_line_id: true } }));
  const goodsIssueLine = async (v: unknown) => check(await prisma.goods_issue_line.findFirst({ where: { goods_issue_line_id: id(v), goods_issue: { warehouse: { plant_id: plant } } }, select: { goods_issue_line_id: true } }));
  const pickingLine = async (v: unknown) => check(await prisma.picking_line.findFirst({ where: { picking_line_id: id(v), picking_order: { warehouse: { plant_id: plant } } }, select: { picking_line_id: true } }));
  const shipmentLine = async (v: unknown) => check(await prisma.shipment_line.findFirst({ where: { shipment_line_id: id(v), shipment: { warehouse: { plant_id: plant } } }, select: { shipment_line_id: true } }));
  const shipmentAllocation = async (v: unknown) => check(await prisma.shipment_lot_allocation.findFirst({ where: { shipment_lot_allocation_id: id(v), shipment_line: { shipment: { warehouse: { plant_id: plant } } } }, select: { shipment_lot_allocation_id: true } }));
  const stockTransferLine = async (v: unknown) => check(await prisma.stock_transfer_line.findFirst({ where: { stock_transfer_line_id: id(v), stock_transfer: arrivable }, select: { stock_transfer_line_id: true } }));

  const optional = async (fn: (v: unknown) => Promise<void>, v: unknown) => { if (v !== undefined && v !== null && v !== '') await fn(v); };

  // Query values supplied by the client are checked before a domain list query applies its plant predicate.
  await Promise.all([
    optional(warehouse, q.warehouseId), optional(warehouse, q.sourceWarehouseId),
    optional(warehouse, q.fromWarehouseId), optional(warehouse, q.toWarehouseId), optional(warehouse, q.destinationWarehouseId),
    optional(location, q.locationId), optional(lot, q.lotId), optional(worker, q.assignedWorkerId),
    optional(shipment, q.shipmentId), optional(issue, q.goodsIssueId), optional(workOrder, q.workOrderId),
    optional(shipmentLine, q.shipmentLineId),
  ]);
  if (q.plantId !== undefined && id(q.plantId) !== plant) throw denied();

  // ⛔ `DELETE` 도 쓰기다 — 여기서 작업자를 심지 않으면 `logisticsWriteActorOf` 가 단말
  //    경로에서 workerId 를 못 찾아 401 을 낸다. 허용 목록에 넣는 것만으로는 안 통한다.
  if (isWrite(key)) await workerNo();

  switch (key) {
    // 내보낼 출고는 실물이 있는 창고의 단말만 본다 — 목록 서비스가 단말 창고로 좁힌다. 다른 조건의 조회는 그대로 단말 공장 범위다.
    case 'GET /logistics/goods-issues':
      if ((q.awaitingScanPostOnly === 'true' || q.awaitingScanPostOnly === true) && (terminal.warehouseId ?? null) === null) {
        throw denied('창고가 지정된 기기에서만 내보낼 출고를 볼 수 있습니다.');
      }
      break;
    // 취소할 이동은 «보낸» 창고가 찾는다 — 창고 없는 단말은 「자기 창고」가 없다.
    case 'GET /logistics/stock-transfers':
      if ((q.dispatchCancelableOnly === 'true' || q.dispatchCancelableOnly === true) && (terminal.warehouseId ?? null) === null) {
        throw denied('창고가 지정된 기기에서만 취소할 이동을 볼 수 있습니다.');
      }
      break;
    case 'GET /logistics/inbound-lots':
    case 'GET /logistics/inbound-receipts':
    case 'GET /logistics/purchase-order-lines':
    case 'GET /logistics/purchase-orders':
    case 'GET /logistics/putaway-tasks':
    case 'GET /logistics/putaway-pending-lots':
    case 'GET /logistics/putaway-pending-lots:lookup':
    case 'GET /logistics/putaway-pending-lots/{lotId}/location-check':
    case 'GET /logistics/putaway-records':
    case 'GET /logistics/shipment-requests':
    case 'GET /logistics/shipment-requests:lookup': // 지시서 코드 해석 — 서비스가 단말 공장 지시서만 찾는다(남의 공장은 404).
    case 'GET /logistics/shipments':
    case 'GET /logistics/product-lot-splits:lookup':
    case 'GET /logistics/product-lot-splits':
    case 'POST /logistics/product-lot-splits':
      break;
    // 도착 창고로 거를 때는 자기 창고만 — 조건을 안 보내는 옛 조회(W/O · 출고로 찾기)는 그대로 단말 공장 범위다.
    case 'GET /logistics/shopfloor-receipts':
      if (q.destinationWarehouseId !== undefined && q.destinationWarehouseId !== '' && id(q.destinationWarehouseId) !== (terminal.warehouseId ?? null)) {
        throw denied('지금 작업 창고로 받은 수령만 볼 수 있습니다.');
      }
      break;
    // 재고 조회(P-06-02)와 같은 기준 — 창고 없는 POP(생산 라인 단말)은 읽지 못한다. 목록 서비스가 단말 창고로 좁힌다.
    case 'GET /logistics/picking-orders':
      if (terminal.terminalTypeCode === 'POP' && (terminal.warehouseId ?? null) === null) throw denied();
      break;
    // 서비스가 보낸 plantId 로 거른다 — 공장은 위 공통 검사가 단말 공장으로 묶고, 두 창고 조건은 여기서 같은 공장인지 본다.
    case 'GET /logistics/warehouse-movements':
    case 'GET /logistics/warehouse-movements/{itemId}':
    case 'GET /logistics/warehouse-movement-documents':
      if ((terminal.warehouseId ?? null) === null) throw denied();
      await Promise.all([optional(warehouse, q.materialWarehouseId), optional(warehouse, q.productionWarehouseId)]);
      break;
    // 분리 기록 → 공장 = 단말 공장(피처 013). 본문 lotIds 는 서비스가 짝인지 본다.
    case 'POST /logistics/product-lot-splits/{productLotSplitId}:confirm':
      await check(await prisma.product_lot_split.findFirst({ where: { product_lot_split_id: id(p.productLotSplitId), plant_id: plant }, select: { product_lot_split_id: true } })); break;
    case 'GET /logistics/goods-issues/{goodsIssueId}':
    case 'GET /logistics/goods-issues/{goodsIssueId}/lines': await issue(p.goodsIssueId); break;
    case 'GET /logistics/inbound-receipt-lines/{inboundReceiptLineId}/variances':
    case 'POST /logistics/inbound-receipt-lines/{inboundReceiptLineId}/variances': await inboundLine(p.inboundReceiptLineId); break;
    case 'GET /logistics/inbound-receipts/{inboundReceiptId}/lines': await inbound(p.inboundReceiptId); break;
    case 'GET /logistics/inbound-lots/{inboundLotId}':
    case 'POST /logistics/inbound-lots/{inboundLotId}:unregister-lots':
    case 'POST /logistics/inbound-lots/{inboundLotId}:close-receipt':
    case 'POST /logistics/inbound-lots/{inboundLotId}:reopen-receipt':
    case 'PATCH /logistics/inbound-lots/{inboundLotId}/lots/supplier-lot-no': await inboundLot(p.inboundLotId); break;
    // 본문에 공장이 없다(단말 공장) — `lots[].lotId` 는 아래 본문 자원 검사가 공장을 본다.
    case 'POST /logistics/inbound-lots:receive': break;
    // W/O 요청과 다른 창고로 오는 요청은 생산 창고 PDA 가 볼 일이 없다 — 유형과 도착 창고를 빼고 부르면 공장 전체 요청이 나온다.
    case 'GET /logistics/material-issue-requests': {
      const own = terminal.warehouseId ?? null;
      if (own === null) throw denied('창고가 지정된 기기에서만 자재 요청을 볼 수 있습니다.');
      if (q.requestTypeCode !== 'REPLENISHMENT' || id(q.destinationWarehouseId) !== own) throw denied('지금 작업 창고로 오는 자재 요청만 볼 수 있습니다.');
      if (Object.keys(q).some((name) => !PDA_REQUEST_LIST_QUERY.has(name))) throw denied();
      break;
    }
    // 공통 검사는 `warehouseId` 하나만 본다 — 여기는 쉼표 목록(`warehouseIds`)이라 따로 센다.
    case 'GET /logistics/material-issue-requests/free-stock': {
      if (terminal.warehouseId == null) throw denied('창고가 지정된 기기에서만 자재 요청을 볼 수 있습니다.');
      const raw = Array.isArray(q.warehouseIds) ? q.warehouseIds : String(q.warehouseIds ?? '').split(',');
      const asked = [...new Set(raw.map((v) => String(v).trim()).filter((v) => v !== ''))].map(id);
      const inPlant = await prisma.warehouse.count({ where: { warehouse_id: { in: asked }, plant_id: plant } });
      if (asked.length === 0 || inPlant !== asked.length) throw denied();
      break;
    }
    case 'GET /logistics/material-issue-requests/{materialIssueRequestId}':
      // 창고 보충 요청(피처 004)은 W/O 가 없다 — 출발 창고의 공장으로 본다.
      await check(await prisma.material_issue_request.findFirst({ where: { material_issue_request_id: id(p.materialIssueRequestId), OR: [
        { work_order: { production_line: { plant_id: plant } } },
        { work_order_id: null, source_warehouse: { plant_id: plant } },
      ] }, select: { material_issue_request_id: true } })); break;
    // 목록(`pickingOrderWhere`)처럼 창고 POP 은 단말 창고에서 나가는 지시서만 — PDA 는 지금처럼 공장만 본다.
    case 'GET /logistics/picking-orders/{pickingOrderId}':
      if (terminal.terminalTypeCode === 'POP') {
        const own = terminal.warehouseId ?? null;
        if (own === null) throw denied();
        await check(await prisma.picking_order.findFirst({ where: { picking_order_id: id(p.pickingOrderId), warehouse_id: own, warehouse: { plant_id: plant } }, select: { picking_order_id: true } }));
        break;
      }
      await pickOrder(p.pickingOrderId); break;
    case 'POST /logistics/picking-orders/{pickingOrderId}:pick-item':
    case 'POST /logistics/picking-orders/{pickingOrderId}:pick-lot':
    case 'POST /logistics/picking-orders/{pickingOrderId}:unpick-lot':
    case 'GET /logistics/picking-orders/{pickingOrderId}/completion-preview':
    case 'POST /logistics/picking-orders/{pickingOrderId}:complete':
      await pickOrder(p.pickingOrderId); break;
    case 'GET /logistics/purchase-orders/{purchaseOrderId}':
      await check(await prisma.purchase_order.findFirst({ where: { purchase_order_id: id(p.purchaseOrderId), plant_id: plant }, select: { purchase_order_id: true } })); break;
    case 'GET /logistics/putaway-tasks/{putawayTaskId}': await putaway(p.putawayTaskId); break;
    case 'GET /logistics/shipments/{shipmentId}': await shipment(p.shipmentId); break;
    case 'GET /logistics/shopfloor-receipts/{shopfloorReceiptId}':
      // 창고 보충 출고 수령(피처 004)은 W/O 가 없다 — 도착 위치 창고의 공장으로 본다.
      await check(await prisma.shopfloor_receipt.findFirst({ where: { shopfloor_receipt_id: id(p.shopfloorReceiptId), OR: [
        { work_order: { production_line: { plant_id: plant } } },
        { work_order_id: null, location: { warehouse: { plant_id: plant } } },
      ] }, select: { shopfloor_receipt_id: true } })); break;
    case 'GET /logistics/stock-transfers/{stockTransferId}/lines': await transferVisible(p.stockTransferId); break;
    case 'POST /logistics/goods-issues':
      if (b.sourceDocumentTypeCode !== 'PICKING_ORDER') throw denied();
      await Promise.all([warehouse(b.sourceWarehouseId), pickOrder(b.sourceDocumentId)]); break;
    // 결재 없는 취소는 자기 창고 출고만이다 — 창고가 지정되지 않은 단말은 「자기 창고」가 없어 어느 출고도 못 취소한다(사용자 결정 2026-12-25).
    case 'POST /logistics/goods-issues/{goodsIssueId}:cancel': {
      const own = await prisma.goods_issue.findFirst({ where: { goods_issue_id: id(p.goodsIssueId), warehouse: { plant_id: plant } }, select: { source_warehouse_id: true } });
      await check(own);
      if (terminal.warehouseId == null || own?.source_warehouse_id !== terminal.warehouseId) throw denied('지금 작업 창고에서 나간 출고만 취소할 수 있습니다.');
      break;
    }
    // 실물이 있는 창고의 PDA 만 내보낸다 — 창고가 지정되지 않은 단말은 「자기 창고」가 없어 어느 출고도 못 내보낸다(사용자 결정 2026-12-25).
    case 'POST /logistics/goods-issues/{goodsIssueId}:scan-post': {
      const own = await prisma.goods_issue.findFirst({ where: { goods_issue_id: id(p.goodsIssueId), warehouse: { plant_id: plant } }, select: { source_warehouse_id: true } });
      await check(own);
      if (terminal.warehouseId == null || own?.source_warehouse_id !== terminal.warehouseId) throw denied('지금 작업 창고에서 나갈 출고만 내보낼 수 있습니다.');
      break;
    }
    // 자기 창고로 오는 직접 요청만 — 요청한 작업자가 아니어도 되고 관리웹에서 만든 것도 된다(사용자 결정 2026-12-25).
    // 자동 보충 요청은 창고 설정이 낸 것이라 PDA 에서 없애지 않는다.
    case 'POST /logistics/material-issue-requests/{materialIssueRequestId}:cancel': {
      const own = terminal.warehouseId ?? null;
      const mine = own === null ? null : await prisma.material_issue_request.findFirst({
        where: { material_issue_request_id: id(p.materialIssueRequestId), request_type_code: 'REPLENISHMENT', replenishment_origin_code: 'DIRECT', location: { warehouse_id: own, warehouse: { plant_id: plant } } },
        select: { material_issue_request_id: true },
      });
      if (mine === null) throw denied('지금 작업 창고에서 직접 낸 자재 요청만 취소할 수 있습니다.');
      break;
    }
    case 'POST /logistics/goods-receipts':
      await Promise.all([plantBody(b, plant), warehouse(b.warehouseId)]); break;
    case 'POST /logistics/inbound-receipts':
    case 'POST /logistics/inbound-receipts:per-line':
      await Promise.all([plantBody(b, plant)]); break;
    case 'POST /logistics/inbound-receipts:split':
      for (const part of [b.normal, b.excess]) if (part !== undefined) await plantBody(object(part), plant);
      if (b.normal === undefined && b.excess === undefined) throw denied();
      break;
    case 'POST /logistics/picking-orders/{pickingOrderId}/lines/{pickingLineId}:pick':
    case 'POST /logistics/picking-orders/{pickingOrderId}/lines/{pickingLineId}:unpick-lots':
      await Promise.all([pickOrder(p.pickingOrderId)]);
      await check(await prisma.picking_line.findFirst({ where: { picking_line_id: id(p.pickingLineId), picking_order_id: id(p.pickingOrderId) }, select: { picking_line_id: true } })); break;
    case 'POST /logistics/putaway-tasks/{putawayTaskId}:complete':
    case 'POST /logistics/putaway-tasks/{putawayTaskId}:complete-temporary':
      await Promise.all([putaway(p.putawayTaskId)]); break;
    // 지시 없는 적치(피처 009) — LOT·위치·창고의 공장은 서비스가 판정 코드(OTHER_PLANT)로 답한다. 아래 본문 자원 검사에서도 뺀다
    //   (다른 공장 위치를 401 이 아니라 400 OTHER_PLANT 로 돌려줘야 PDA 가 판정 문구를 보인다).
    case 'POST /logistics/putaway-pending-lots/{lotId}:putaway':
    case 'POST /logistics/putaway-pending-lots/{lotId}:putaway-temporary':
      return;
    case 'POST /logistics/recycle-entries':
      // 재생재 본문에는 plantId가 없다. 실제 창고/위치 소유 공장으로 검증한다.
      await warehouse(b.warehouseId); break;
    // 자기 창고로 받을 자재만 요청한다. 보내는 자재 창고는 서버가 정한다 — PDA 가 고르면 다른 창고 재고를 끌어올 수 있다.
    case 'POST /logistics/replenishment-requests': {
      const own = terminal.warehouseId ?? null;
      if (own === null || !(await isProductionWarehouse(prisma, own))) throw denied('생산 창고가 지정된 기기에서만 자재를 요청할 수 있습니다.');
      if (id(b.productionWarehouseId) !== own) throw denied('지금 작업 창고로 받을 자재만 요청할 수 있습니다.');
      if (Array.isArray(b.lines) && b.lines.some((line) => object(line).sourceWarehouseId != null)) throw denied('보내는 창고는 기기에서 고를 수 없습니다.');
      break;
    }
    case 'POST /logistics/shipment-requests/{shipmentRequestId}/lines/{shipmentRequestLineId}:pick':
    case 'POST /logistics/shipment-requests/{shipmentRequestId}/lines/{shipmentRequestLineId}:pick-lot': {
      await pickableLine(p.shipmentRequestId, p.shipmentRequestLineId);
      // 줄 출고 창고가 있는 사업부 지시서(피처 012)는 다른 공장 LOT 도 받아서 서비스가 409 `LOT_NOT_IN_LINE_WAREHOUSE`(LOT 이 있는
      // 창고)로 답한다 — 여기서 LOT 공장으로 401 을 내면 PDA 가 「어느 창고에 있는지」를 못 보인다. 옛 줄은 지금처럼 LOT 공장을 본다.
      const line = await prisma.shipment_request_line.findFirst({ where: { shipment_request_line_id: id(p.shipmentRequestLineId) }, select: { warehouse_id: true } });
      if (line?.warehouse_id != null) return;
      await optional(lot, b.lotId); break;
    }
    case 'GET /logistics/shipment-requests/{shipmentRequestId}':
      await businessUnitRequest(p.shipmentRequestId); break;
    // 다른 사업부 지시서는 서비스가 403 `BUSINESS_UNIT_MISMATCH` 로 답한다(피처 012 FR-013 — POP 이 「다른 사업부」를 보인다).
    case 'POST /logistics/shipment-requests/{shipmentRequestId}:complete':
      await check(await prisma.shipment_request.findFirst({ where: { shipment_request_id: id(p.shipmentRequestId) }, select: { shipment_request_id: true } })); break;
    // 피킹 LOT 행 → 그 줄이 단말 범위 안(피처 012 R-2 · 010 은 지시서 이행 공장).
    case 'POST /logistics/shipment-request-lots/{shipmentRequestLotId}:replace':
    case 'POST /logistics/shipment-request-lots/{shipmentRequestLotId}:unpick':
    case 'PUT /logistics/shipment-request-lots/{shipmentRequestLotId}/management-code':
      await check(await prisma.shipment_request_lot.findFirst({ where: {
        shipment_request_lot_id: id(p.shipmentRequestLotId), shipment_request_line: lineScope,
      }, select: { shipment_request_lot_id: true } })); break;
    // 받은 창고의 작업자면 누구나 — 받은 사람이 아니어도 된다. 도착 위치가 없는 수령은 어느 창고 것인지 가릴 수 없어 관리웹에서만 취소한다.
    case 'POST /logistics/shopfloor-receipts/{shopfloorReceiptId}:cancel': {
      const own = terminal.warehouseId ?? null;
      const mine = own === null ? null : await prisma.shopfloor_receipt.findFirst({
        where: { shopfloor_receipt_id: id(p.shopfloorReceiptId), location: { warehouse_id: own, warehouse: { plant_id: plant } } },
        select: { shopfloor_receipt_id: true },
      });
      if (mine === null) throw denied('지금 작업 창고로 받은 수령만 취소할 수 있습니다.');
      break;
    }
    case 'POST /logistics/shopfloor-receipts':
      // 창고 보충 출고 수령(피처 004)은 W/O 를 보내지 않는다.
      await Promise.all([issue(b.goodsIssueId), optional(workOrder, b.workOrderId)]); break;
    // 반출은 «출발» 창고 기준이다 — 도착 창고는 다른 공장이어도 된다. 그때 창고가 지정된 단말은 자기 창고에서만 보낸다.
    case 'POST /logistics/stock-transfers': {
      await warehouse(b.fromWarehouseId);
      const to = await prisma.warehouse.findUnique({ where: { warehouse_id: id(b.toWarehouseId) }, select: { plant_id: true } });
      if (to !== null && to.plant_id !== plant && terminal.warehouseId != null && id(b.fromWarehouseId) !== terminal.warehouseId) {
        throw denied('지금 작업 창고의 자재만 다른 공장으로 보낼 수 있습니다.');
      }
      break;
    }
    case 'POST /logistics/stock-transfers/{stockTransferId}:arrive':
      await Promise.all([transfer(p.stockTransferId)]); break;
    // 반출은 같은 공장이면 어느 창고 것이든 보내지만 취소는 물건을 보낸 창고만 한다 — 재고가 그 창고로 돌아온다.
    case 'POST /logistics/stock-transfers/{stockTransferId}:cancel': {
      const sent = await prisma.stock_transfer.findFirst({ where: { stock_transfer_id: id(p.stockTransferId) }, select: { from_warehouse_id: true } });
      await check(sent);
      if (terminal.warehouseId == null || sent?.from_warehouse_id !== terminal.warehouseId) throw denied('지금 작업 창고에서 보낸 이동만 취소할 수 있습니다.');
      break;
    }
    // 창고 이동 반출과 달리 단말 창고로 좁힌다 — 창고가 지정되지 않은 단말은 「자기 창고」가 없어 어느 창고도 못 옮긴다.
    case 'POST /logistics/location-moves':
      if (id(b.warehouseId) !== terminal.warehouseId) throw denied('지금 작업 창고의 자재만 위치를 옮길 수 있습니다.');
      break;
    default: throw denied();
  }

  if (isWrite(key)) await checkBodyResources(b, { warehouse, location, lot, worker, issue, inbound, inboundLine, pickOrder, putaway, shipment, transfer, workOrder, purchaseOrderLine, goodsReceiptLine, goodsIssueLine, pickingLine, shipmentLine, stockTransferLine, shipmentAllocation }, plant,
    // 반출의 도착 창고 · 도착 위치는 다른 공장일 수 있다 — 위에서 따로 본다(위치가 그 창고 것인지는 서비스가 본다).
    key === 'POST /logistics/stock-transfers' ? TRANSFER_DESTINATION_KEYS : NO_KEYS);
}

const NO_KEYS: ReadonlySet<string> = new Set();
const PDA_REQUEST_LIST_QUERY: ReadonlySet<string> = new Set(['requestTypeCode', 'destinationWarehouseId', 'itemId', 'replenishmentStatus', 'page', 'size', 'sort']);
const TRANSFER_DESTINATION_KEYS: ReadonlySet<string> = new Set(['toWarehouseId', 'toLocationId']);

async function checkBodyResources(
  body: Record<string, unknown>,
  checks: Record<string, (v: unknown) => Promise<void>>,
  plant: bigint,
  skip: ReadonlySet<string> = NO_KEYS,
): Promise<void> {
  const names: Record<string, string> = {
    warehouseId: 'warehouse', sourceWarehouseId: 'warehouse', fromWarehouseId: 'warehouse', toWarehouseId: 'warehouse',
    locationId: 'location', fromLocationId: 'location', toLocationId: 'location', destinationLocationId: 'location', sourceLocationId: 'location',
    actualLocationId: 'location', dockLocationId: 'location', lotId: 'lot', workerId: 'worker',
    assignedWorkerId: 'worker', goodsIssueId: 'issue', inboundReceiptId: 'inbound',
    inboundReceiptLineId: 'inboundLine', pickingOrderId: 'pickOrder', putawayTaskId: 'putaway',
    shipmentId: 'shipment', stockTransferId: 'transfer', workOrderId: 'workOrder',
    purchaseOrderLineId: 'purchaseOrderLine', goodsReceiptLineId: 'goodsReceiptLine',
    goodsIssueLineId: 'goodsIssueLine', pickingLineId: 'pickingLine', shipmentLineId: 'shipmentLine',
    stockTransferLineId: 'stockTransferLine', originalShipmentLotAllocationId: 'shipmentAllocation',
  };
  for (const [key, value] of Object.entries(body)) {
    if (value === undefined || value === null || skip.has(key)) continue;
    if (key === 'plantId') { if (id(value) !== plant) throw denied(); continue; }
    if (names[key]) await checks[names[key]](value);
    else if (Array.isArray(value)) {
      for (const entry of value) if (entry && typeof entry === 'object' && !Array.isArray(entry)) await checkBodyResources(object(entry), checks, plant, skip);
    } else if (value && typeof value === 'object') {
      await checkBodyResources(object(value), checks, plant, skip);
    }
  }
}

async function plantBody(body: Record<string, unknown>, plant: bigint): Promise<void> {
  if (id(body.plantId) !== plant) throw denied();
}
function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function id(value: unknown): bigint {
  if ((typeof value !== 'string' && typeof value !== 'number') || !/^\d+$/.test(String(value))) return -1n;
  const parsed = BigInt(value);
  return parsed > 0n && parsed < 9223372036854775808n ? parsed : -1n;
}
/** 쓰기로 치는 동사 — 작업자 사번과 본문 자원 검사가 걸리는 기준이다. */
function isWrite(key: string): boolean {
  return key.startsWith('POST ') || key.startsWith('PUT ') || key.startsWith('PATCH ') || key.startsWith('DELETE ');
}
function denied(message = '단말 인증 범위 밖입니다.'): ContractException {
  return new ContractException(HttpStatus.UNAUTHORIZED, [{ scope: 'screen', code: ERROR_CODE.PERMISSION_DENIED, message }]);
}
