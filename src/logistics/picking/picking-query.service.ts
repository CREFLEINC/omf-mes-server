import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ERROR_CODE, field, one } from '../../common/errors';
import { filter } from '../../common/master';
import { PagedResponse, pageRequest, pagedResponse } from '../../common/pagination';
import { PrismaService } from '../../prisma/prisma.service';
import { DemandWorkOrders, demandWorkOrders } from '../demand-work-orders';
import { ordersWithUnreceivedIssue } from '../shopfloor-receipt/issue-remaining';
import { TerminalListScope } from '../terminal-list-scope';
import {
  DEMAND_WORK_ORDER_SELECT,
  PICKING_LINE_INCLUDE,
  PickingItemView,
  PickingLineRow,
  PickingOrderDetail,
  PickingOrderRow,
  PickingOrderView,
  WORK_ORDER_PLAN_SELECT,
  pickSequenceRanks,
  pickingLineView,
  pickingOrderView,
  recommendedRanks,
  workOrderPlan,
} from './picking-view';
import { ItemPackaging, itemPackaging } from './item-packaging';
import { pickedItemCounts } from './picked-item-count';
import { ItemReceiptView, NO_ITEM_RECEIPT, OrderReceipt, itemReceipts, orderReceipts, waitingReceipts } from './order-receipt';
import { PickingProgressCounts, WaitingReceipts, needsReceipts, needsRequestOrder, orderedPickings, progressCountsOf, progressWhere } from './picking-list-order';
import { pickedLotsByLine } from './picking-picked-lots';
import { waitingLotCounts } from './picking-waiting-lots';
import { receivedPeriodWhere } from './received-period';
import { completionOf } from './whole-lot/completion-record';
import { LocationGuide, locationGuide } from './whole-lot/location-guide';
import { PickableLot, exhaustedOf, pickableLots } from './whole-lot/lot-balances';
import { itemNeeds, needItemOf } from './whole-lot/need';
import { wholeLotOrderWhere } from './whole-lot/whole-lot-order';
import { forThisOrder, pickedOnOtherOrders } from './whole-lot/other-orders';
import { ordersWithoutStock } from './whole-lot/stock-availability';
import { pairKey } from '../../core/material-issue/planned-stock';
import { ItemLevelStock, itemLevelStock } from '../../core/material-issue/stock-cover';

export interface PickingOrderQuery {
  assignedWorkerId?: unknown;
  warehouseId?: unknown;
  /** 받을 창고 — 다른 창고에서 이 창고로 보낼 출고 요청만(생산 창고 POP 「자재 창고에 요청」 · 사용자 결정 2026-12-28). */
  toWarehouseId?: unknown;
  statusCode?: string;
  sourceDocumentId?: unknown;
  /** 피처 021 — true 는 통째 지시서만(M-01-16), false 는 그 밖만(M-01-08). */
  wholeLot?: unknown;
  sourceDocumentTypeCode?: string;
  /** 창고 POP 「출고 요청」(P-06-05)의 조건 — 뜻은 계약에 있다(사용자 승인 2026-12-26). */
  progress?: 'ALL' | 'OPEN' | 'NO_STOCK' | 'WAITING' | 'PICKING' | 'DONE' | 'NOT_RECEIVED' | 'IN_TRANSIT' | 'PARTIAL' | 'RECEIVED';
  /** 참이면 진행 상태별 건수를 함께 센다 — 목록을 단추 없이 쓰는 화면(PDA)은 세지 않는다. */
  withProgressCounts?: unknown;
  dueFrom?: string;
  dueTo?: string;
  q?: string;
  /** 자재를 쓸 생산 라인의 코드 · 이름. */
  lineQ?: string;
  sort?: 'due';
  /** PDA 출고 대기 — 집었지만 내지 않은 LOT 이 있는 지시서만 · 그 LOT 이 이 번호인 지시서만. */
  issueWaiting?: unknown;
  waitingLotNo?: string;
  /** PDA 자재 입고 — 받을 출고가 남은 지시서만. */
  shopfloorReceiptWaiting?: unknown;
  /** PDA 입고 이력 — 이 기간(양 끝 포함)에 입고한 지시서만. */
  shopfloorReceivedFrom?: string;
  shopfloorReceivedTo?: string;
  page?: unknown;
  size?: unknown;
}

/**
 * 피킹 지시 조회 2건. 화면은 `M-01-08`(자재 출고 피킹)이 소유한다.
 * ⛔ 여기서는 지시·라인을 만들지 않는다 — 출고요청이 발행될 때 `core/picking` 이 만든다(P-12 · 문의 045).
 */
@Injectable()
export class PickingQueryService {
  constructor(private readonly prisma: PrismaService) {}

  /** 트랜잭션 밖 되읽기 — 통째 지시서 상세가 같은 클라이언트로 판정 질의를 돈다. */
  get db(): Prisma.TransactionClient {
    return this.prisma;
  }

  async list(query: PickingOrderQuery, terminal?: TerminalListScope): Promise<PagedResponse<PickingOrderView> & { progressCounts?: PickingProgressCounts }> {
    const page = pageRequest({ page: number(query.page), size: number(query.size) });
    const onlyWaiting = { AND: await Promise.all([this.issueWaitingWhere(query), receiptWaitingWhere(this.prisma, query, terminal), receivedPeriodWhere(this.prisma, query, terminal)]) };
    const where = { AND: [pickingOrderWhere(query, terminal), onlyWaiting] };
    const counting = query.withProgressCounts === true || query.withProgressCounts === 'true';
    const waiting: WaitingReceipts = counting || needsReceipts(query) ? await waitingReceipts(this.prisma) : new Map();

    const [rows, total] = needsRequestOrder(query) || receivingWarehouseId(query) !== undefined
      ? await this.byRequest(where, query, waiting, page)
      : await Promise.all([this.urgentFirst(where, page), this.prisma.picking_order.count({ where })]);
    const meta = await orderMeta(this.prisma, rows, await demandWorkOrders(this.prisma, requestIdsOf(rows)));
    const body = pagedResponse(rows.map((row) => pickingOrderView(row, meta(row))), total, page);
    return counting ? { ...body, progressCounts: await this.progressCounts(query, waiting, onlyWaiting, terminal) } : body;
  }

  private async issueWaitingWhere(query: PickingOrderQuery): Promise<Prisma.picking_orderWhereInput> {
    if (query.issueWaiting !== true && query.issueWaiting !== 'true' && query.waitingLotNo === undefined) return {};
    const counts = await waitingLotCounts(this.prisma, { lotNo: query.waitingLotNo });
    return { picking_order_id: { in: [...counts.keys()] } };
  }

  private async progressCounts(
    query: PickingOrderQuery, waiting: WaitingReceipts, onlyWaiting: Prisma.picking_orderWhereInput, terminal?: TerminalListScope,
  ): Promise<PickingProgressCounts> {
    const all: PickingOrderQuery = { ...query, progress: 'NOT_RECEIVED', sort: undefined };
    const rows = await orderedPickings(this.prisma, { AND: [pickingOrderWhere(all, terminal), onlyWaiting] }, all, waiting, receivingWarehouseId(all));
    return progressCountsOf(this.prisma, rows);
  }

  private async byRequest(
    where: Prisma.picking_orderWhereInput, query: PickingOrderQuery, waiting: WaitingReceipts, page: { skip: number; take: number },
  ): Promise<[PickingOrderRow[], number]> {
    const ids = (await orderedPickings(this.prisma, where, query, waiting, receivingWarehouseId(query))).map((row) => row.picking_order_id);
    const shown = ids.slice(page.skip, page.skip + page.take);
    const rows = await this.prisma.picking_order.findMany({ where: { picking_order_id: { in: shown } } });
    const byId = new Map(rows.map((row) => [row.picking_order_id, row]));
    return [shown.flatMap((id) => byId.get(id) ?? []), ids.length];
  }

  /**
   * 끝나지 않은 긴급 지시서를 앞에 두고 PK 역순으로 읽는다(사용자 결정 2026-12-26). 지시서는 요청을 관계로 갖지 않아(원천이 여럿)
   * 요청 칸으로 정렬할 수 없다 — 긴급 지시서 수로 쪽 경계를 갈라 두 번 읽는다. 끝난 긴급 지시서는 제자리에 둔다.
   */
  private async urgentFirst(where: Prisma.picking_orderWhereInput, page: { skip: number; take: number }): Promise<PickingOrderRow[]> {
    const requests = await this.prisma.material_issue_request.findMany({
      where: { is_urgent: true, status_code: 'REGISTERED' }, select: { material_issue_request_id: true },
    });
    const urgent: Prisma.picking_orderWhereInput = {
      source_document_type_code: 'MATERIAL_ISSUE_REQUEST', status_code: 'REGISTERED',
      source_document_id: { in: requests.map((row) => row.material_issue_request_id) },
    };
    const read = (scope: Prisma.picking_orderWhereInput, skip: number, take: number) =>
      this.prisma.picking_order.findMany({ where: { AND: [where, scope] }, orderBy: { picking_order_id: 'desc' }, skip, take });
    if (requests.length === 0) return read({}, page.skip, page.take);
    const count = await this.prisma.picking_order.count({ where: { AND: [where, urgent] } });
    const head = page.skip < count ? await read(urgent, page.skip, page.take) : [];
    const rest = page.take - head.length;
    return rest === 0 ? head : [...head, ...(await read({ NOT: urgent }, Math.max(page.skip - count, 0), rest))];
  }

  /**
   * 없으면 404 다(계약 선언). 라인은 **`line_no asc`** — 순위 정렬은 널 라인이 섞여 흔들린다(R-21).
   * `db` — 통째 집기·완료가 같은 트랜잭션에서 되읽는다. `pickableOf` — 이 창고에서 지금 집을 수 있는 LOT(통째 지시서의
   * 「다 집음」 · 「집을 LOT 없음」 · 집기 전 출고 예정 · 줄의 `pickable` · omf-all-around#469). 없으면 그 판정을 하지 않는다.
   * `keepLineIds` — 집은 양이 0 이어도 싣는 줄(방금 다 뺀 줄을 응답으로 되돌릴 때).
   */
  async get(
    pickingOrderId: number,
    db: Prisma.TransactionClient = this.prisma,
    pickableOf?: (order: PickingOrderRow, lines: PickingLineRow[]) => Promise<readonly PickableLot[]>,
    keepLineIds: readonly number[] = [],
  ): Promise<PickingOrderDetail> {
    const order = await db.picking_order.findUnique({
      where: { picking_order_id: pickingOrderId },
    });
    if (!order) throw new NotFoundException('없는 피킹 지시입니다.');

    const lines = await db.picking_line.findMany({
      // 품목 단위 지시서의 줄은 집은 LOT 이다 — 도로 뺀 줄(0)은 싣지 않는다.
      where: { picking_order_id: pickingOrderId, ...(order.item_level ? { OR: [{ picked_qty: { gt: 0 } }, { picking_line_id: { in: keepLineIds.map(BigInt) } }] } : {}) },
      orderBy: { line_no: 'asc' },
      include: PICKING_LINE_INCLUDE,
    });
    const [picked, holds, demand, stock] = await Promise.all([
      pickedLotsByLine(db, lines),
      holdsOf(db, lines.map((line) => line.lot_id)),
      demandWorkOrders(db, requestIdsOf([order])),
      order.item_level && order.status_code === 'REGISTERED' ? itemLevelStock(db, [order.warehouse_id]) : undefined,
    ]);
    const meta = (await orderMeta(db, [order], demand, stock))(order);
    const toOther = meta.toWarehouse !== null && meta.toWarehouse.warehouseId !== Number(order.warehouse_id);
    const ranks = meta.wholeLot ? recommendedRanks(lines) : pickSequenceRanks(lines);
    const pickable = meta.wholeLot && pickableOf !== undefined ? await pickableOf(order, lines) : null;
    const pickableLotIds = pickable === null ? null : new Set(pickable.map((lot) => lot.lotId));

    return {
      pickingOrder: pickingOrderView(order, meta),
      lines: lines.map((line) => {
        const lots = picked.get(line.picking_line_id);
        const view = {
          ...pickingLineView(line, holds.get(line.lot_id) ?? null, ranks.get(line.picking_line_id) ?? null),
          issuedQty: lots?.issuedQty ?? 0, pickedLots: lots?.pickedLots ?? [], lotRemainingQty: lots?.lotRemainingQty ?? 0,
          demandWorkOrders: line.material_issue_request_line_id === null
            ? [] : demand.ofLines([{ requestId: order.source_document_id, requestLineId: line.material_issue_request_line_id }]),
        };
        /* 이 지시서가 집은 줄은 가용이 0 이라 집합에 없다 — 집은 줄은 참으로 둔다. */
        return pickableLotIds === null ? view : { ...view, pickable: line.picked_qty.gt(0) || pickableLotIds.has(line.lot_id) };
      }),
      ...(meta.wholeLot
        ? {
            items: await itemViews(db, order, lines, pickable, demand, toOther, stock),
            completion: await completionOf(db, order),
          }
        : order.source_document_type_code === 'MATERIAL_ISSUE_REQUEST'
          // 줄 피킹 지시서도 요청 품목을 다 싣는다 — 재고가 없어 줄이 안 생긴 품목도 보인다(창고 POP P-06-05 · 사용자 결정 2026-12-25).
          ? { items: await itemViews(db, order, lines, null, demand, toOther, stock) }
          : {}),
    };
  }
}

/** 목록·상세의 파생 칸 — 출발 창고 이름 · 통째 여부(지시서 머리의 `whole_lot`) · W/O 번호 · 출고 작업일 · 자재 수 · 집은 LOT 수 · 피킹을 마친 품목 수 · 집을 재고 있음 · 받는 창고 · 첫 품목 · 요청 수량 합. */
export type OrderMeta = Parameters<typeof pickingOrderView>[1];

const requestIdsOf = (rows: readonly PickingOrderRow[]): bigint[] =>
  rows.filter((row) => row.source_document_type_code === 'MATERIAL_ISSUE_REQUEST').map((row) => row.source_document_id);

async function orderMeta(
  db: Prisma.TransactionClient, rows: readonly PickingOrderRow[], demand: DemandWorkOrders, stock?: ItemLevelStock,
): Promise<(row: PickingOrderRow) => OrderMeta> {
  const requestIds = requestIdsOf(rows);
  const [warehouses, requests, picked, empty, doneItems, receipts, waitingLots, firstOrders] = await Promise.all([
    db.warehouse.findMany({
      where: { warehouse_id: { in: [...new Set(rows.map((row) => row.warehouse_id))] } },
      select: { warehouse_id: true, warehouse_name: true },
    }),
    requestIds.length === 0
      ? []
      : db.material_issue_request.findMany({
          where: { material_issue_request_id: { in: requestIds } },
          select: {
            material_issue_request_id: true, issue_request_no: true, created_at: true, required_at: true, is_urgent: true, issue_work_date: true,
            work_order: { select: WORK_ORDER_PLAN_SELECT },
            demand_work_order: { select: DEMAND_WORK_ORDER_SELECT },
            location: {
              select: {
                location_id: true, location_code: true, alias_name: true,
                warehouse: { select: { warehouse_id: true, warehouse_code: true, warehouse_name: true } },
              },
            },
            material_issue_request_line: {
              orderBy: { line_no: 'asc' },
              select: {
                item_id: true, requested_qty: true, uom: { select: { uom_code: true } },
                item: { select: { item_code: true, item_name: true, erp_spec: true } },
              },
            },
          },
        }),
    db.picking_line.findMany({
      where: { picking_order_id: { in: rows.map((row) => row.picking_order_id) }, picked_qty: { gt: 0 } },
      select: { picking_order_id: true, lot_id: true },
    }),
    ordersWithoutStock(db, rows, stock?.shares),
    pickedItemCounts(db, rows),
    orderReceipts(db, rows.map((row) => row.picking_order_id)),
    waitingLotCounts(db, { orderIds: rows.map((row) => row.picking_order_id) }),
    firstOrderOf(db, requestIds),
  ]);
  const nameOf = new Map(warehouses.map((row) => [row.warehouse_id, row.warehouse_name]));
  const requestOf = new Map(requests.map((row) => [row.material_issue_request_id, row]));
  return (row) => {
    const request = row.source_document_type_code === 'MATERIAL_ISSUE_REQUEST' ? requestOf.get(row.source_document_id) : undefined;
    return {
      wholeLot: row.whole_lot,
      itemLevel: row.item_level,
      warehouseName: nameOf.get(row.warehouse_id) ?? '',
      workOrderNo: request?.work_order?.work_order_no ?? null,
      issueWorkDate: request?.issue_work_date?.toISOString().slice(0, 10) ?? null,
      ...workOrderPlan(request?.work_order ?? null, request?.demand_work_order ?? null),
      itemCount: new Set(request?.material_issue_request_line.map((line) => line.item_id) ?? []).size,
      pickedLotCount: new Set(picked.filter((line) => line.picking_order_id === row.picking_order_id).map((line) => line.lot_id)).size,
      waitingLotCount: waitingLots.get(row.picking_order_id) ?? 0,
      pickedItemCount: doneItems.get(row.picking_order_id)?.picked ?? 0,
      issuedItemCount: doneItems.get(row.picking_order_id)?.issued ?? 0,
      receivedItemCount: doneItems.get(row.picking_order_id)?.received ?? 0,
      sentItemCount: doneItems.get(row.picking_order_id)?.sent ?? 0,
      sentReceivedItemCount: doneItems.get(row.picking_order_id)?.sentReceived ?? 0,
      stockAvailable: !empty.has(row.picking_order_id),
      issueRequestNo: request?.issue_request_no ?? null,
      requestedAt: request?.created_at.toISOString() ?? null,
      requiredAt: request?.required_at?.toISOString() ?? null,
      urgent: request?.is_urgent ?? false,
      additional: request !== undefined && (firstOrders.get(row.source_document_id) ?? row.picking_order_id) < row.picking_order_id,
      demandWorkOrders: request === undefined ? [] : demand.ofRequest(request.material_issue_request_id),
      ...requestSummary(request),
      ...receiptSummary(receipts.get(row.picking_order_id)),
    };
  };
}

/** 출고 요청마다 취소되지 않은 첫 지시서 — 그보다 뒤에 만든 지시서가 「추가」다. */
async function firstOrderOf(db: Prisma.TransactionClient, requestIds: readonly bigint[]): Promise<Map<bigint, bigint | null>> {
  if (requestIds.length === 0) return new Map();
  const rows = await db.picking_order.groupBy({
    by: ['source_document_id'], _min: { picking_order_id: true },
    where: { source_document_type_code: 'MATERIAL_ISSUE_REQUEST', source_document_id: { in: [...requestIds] }, status_code: { not: 'CANCELLED' } },
  });
  return new Map(rows.map((row) => [row.source_document_id, row._min.picking_order_id]));
}

function receiptSummary(receipt: OrderReceipt | undefined): Pick<OrderMeta, 'receiptStateCode' | 'issuedAt' | 'receiptLateDays'> {
  return { receiptStateCode: receipt?.stateCode ?? null, issuedAt: receipt?.issuedAt.toISOString() ?? null, receiptLateDays: receipt?.lateDays ?? 0 };
}

type RequestForMeta = {
  location: {
    location_id: bigint; location_code: string; alias_name: string | null;
    warehouse: { warehouse_id: bigint; warehouse_code: string; warehouse_name: string };
  } | null;
  material_issue_request_line: {
    item_id: bigint; requested_qty: Prisma.Decimal; uom: { uom_code: string }; item: { item_code: string; item_name: string; erp_spec: string | null };
  }[];
};

/** PDA 목록 카드(점검 25) — 받는 창고 · 받는 위치 · 첫 줄 품목 · 요청 수량 합. 단위가 섞이면 더하지 않는다. */
function requestSummary(request: RequestForMeta | undefined): Pick<OrderMeta, 'toWarehouse' | 'toLocation' | 'leadItem' | 'requestedQty' | 'uomCode'> {
  const location = request?.location ?? null;
  const warehouse = location?.warehouse;
  const lines = request?.material_issue_request_line ?? [];
  const lead = lines[0];
  const uomCodes = new Set(lines.map((line) => line.uom.uom_code));
  const oneUom = uomCodes.size === 1 ? lead.uom.uom_code : null;
  return {
    toWarehouse: warehouse === undefined
      ? null
      : { warehouseId: Number(warehouse.warehouse_id), warehouseCode: warehouse.warehouse_code, warehouseName: warehouse.warehouse_name },
    toLocation: location === null
      ? null
      : { locationId: Number(location.location_id), locationCode: location.location_code, locationAlias: location.alias_name },
    leadItem: lead === undefined ? null : { itemId: Number(lead.item_id), itemCode: lead.item.item_code, itemName: lead.item.item_name, itemSpec: lead.item.erp_spec },
    requestedQty: oneUom === null ? null : lines.reduce((sum, line) => sum.plus(line.requested_qty), new Prisma.Decimal(0)).toNumber(),
    uomCode: oneUom,
  };
}

/** 지시서의 품목 요약 — 요청 줄(요청 수량)과 피킹 줄(집은 양)에서 푼다. 열린 통째 지시서는 위치 안내와 집기 전 출고 예정을 배정으로 낸다. */
async function itemViews(
  db: Prisma.TransactionClient,
  order: PickingOrderRow,
  lines: readonly PickingLineRow[],
  pickable: readonly PickableLot[] | null,
  demand: DemandWorkOrders,
  toOtherWarehouse: boolean,
  stock: ItemLevelStock | undefined,
): Promise<PickingItemView[]> {
  const requestLines = forThisOrder(...await Promise.all([
    db.material_issue_request_line.findMany({
      where: { material_issue_request_id: order.source_document_id },
      orderBy: { line_no: 'asc' },
      select: {
        material_issue_request_line_id: true, line_no: true, item_id: true, uom_id: true, requested_qty: true, cart_load_qty: true,
        item: { select: { item_code: true, item_name: true, erp_spec: true } }, uom: { select: { uom_code: true } },
      },
    }),
    pickedOnOtherOrders(db, order),
  ]));
  const itemIds = [...new Set(requestLines.map((line) => line.item_id))];
  const pickableLotIds = pickable === null ? null : new Set(pickable.map((lot) => lot.lotId));
  const open = order.status_code === 'REGISTERED';
  // 줄 피킹 지시서는 위치 안내가 없다(위치는 줄에 있다). 「집을 LOT 없음」은 열린 지시서만 그 창고의 집을 수 있는 LOT 으로 본다.
  const needItem = needItemOf(requestLines);
  const [guide, receiptOf, packagingOf, shortageOf]: [LocationGuide | null, (itemId: bigint) => ItemReceiptView, (itemId: bigint) => ItemPackaging, Map<bigint, Prisma.Decimal>] = await Promise.all([
    open && (order.whole_lot || order.item_level) ? locationGuide(db, order, requestLines, lines, stock?.shares) : null,
    toOtherWarehouse ? itemReceipts(db, order.picking_order_id, needItem) : () => NO_ITEM_RECEIPT,
    itemPackaging(db, order.warehouse_id, requestLines),
    order.item_level ? shortageByItem(db, order.warehouse_id, itemIds) : new Map(),
  ]);
  const exhausted = pickable !== null
    ? exhaustedOf(itemIds, pickable)
    : stock !== undefined
      // LOT 을 나눠 집으므로 다른 지시서가 일부 집은 LOT 도 남은 양이 있으면 재고다.
      ? new Set(itemIds.filter((itemId) => !stock.available.get(pairKey(order.warehouse_id, itemId))?.gt(0)))
    : open && !order.whole_lot
      ? exhaustedOf(itemIds, await pickableLots(db, { warehouseId: order.warehouse_id, itemIds, pickingOrderId: order.picking_order_id }))
      : new Set<bigint>();
  const needs = itemNeeds(
    requestLines.map((line) => ({ itemId: line.item_id, requestedQty: line.requested_qty })),
    lines.map((line) => ({
      itemId: needItem(line), recommended: line.recommended, plannedQty: line.planned_qty, pickedQty: line.picked_qty,
      ...(pickableLotIds === null ? {} : { available: pickableLotIds.has(line.lot_id) }),
    })),
    exhausted,
    guide?.issueQty,
  );
  const orderDemand = demand.ofRequest(order.source_document_id);
  return needs.map((need) => {
    const own = requestLines.filter((row) => row.item_id === need.itemId);
    const line = own.at(0);
    const noStock = own.reduce((sum, row) => sum.plus(stock?.shares.get(row.material_issue_request_line_id)?.noStockQty ?? 0), new Prisma.Decimal(0));
    const itemDemand = demand.ofLines(own.map((row) => ({ requestId: order.source_document_id, requestLineId: row.material_issue_request_line_id })));
    return {
      itemId: Number(need.itemId),
      itemCode: line?.item.item_code ?? '',
      itemName: line?.item.item_name ?? '',
      itemSpec: line?.item.erp_spec ?? null,
      uomCode: line?.uom.uom_code ?? '',
      requestedQty: need.requestedQty.toNumber(),
      cartLoadQty: own.find((row) => row.cart_load_qty !== null)?.cart_load_qty?.toNumber() ?? null,
      pickedQty: need.pickedQty.toNumber(),
      remainingQty: need.remainingQty.toNumber(),
      plannedIssueQty: need.plannedIssueQty.toNumber(),
      excessQty: need.excessQty.toNumber(),
      fullyPicked: need.fullyPicked,
      noLotLeft: need.noLotLeft,
      ...packagingOf(need.itemId),
      ...receiptOf(need.itemId),
      ...(order.item_level
        ? {
            noStockQty: noStock.toNumber(),
            shortageQty: Prisma.Decimal.min(noStock, shortageOf.get(need.itemId) ?? 0).toNumber(),
            // 품목의 W/O 는 지시서 W/O 의 일부라 수가 같으면 같은 값이다 — 품목 646개짜리 요청에서 응답의 40%가 이 반복이었다.
            ...(itemDemand.length === orderDemand.length ? {} : { demandWorkOrders: itemDemand }),
          }
        : {}),
      locations: guide?.locations.get(need.itemId) ?? [],
    };
  });
}

/** 이 창고에 「실재고 부족」으로 묶인 수량 — 품목마다. */
async function shortageByItem(db: Prisma.TransactionClient, warehouseId: bigint, itemIds: bigint[]): Promise<Map<bigint, Prisma.Decimal>> {
  const rows = await db.inventory_balance.groupBy({
    by: ['item_id'], where: { warehouse_id: warehouseId, item_id: { in: itemIds }, blocked_qty: { gt: 0 } }, _sum: { blocked_qty: true },
  });
  return new Map(rows.map((row) => [row.item_id, row._sum.blocked_qty ?? new Prisma.Decimal(0)]));
}

/** LOT id 집합으로 **한 번** 판다 — 라인마다 돌면 지시 하나에 질의가 N 개 난다(I-4.md R-7 모양). */
async function holdsOf(db: Prisma.TransactionClient, lotIds: bigint[]): Promise<Map<bigint, string>> {
  if (lotIds.length === 0) return new Map();
  const rows = await db.lot_hold.findMany({
    where: { lot_id: { in: lotIds }, released_at: null },
    orderBy: { held_at: 'desc' },
    select: { lot_id: true, reason_code: true },
  });
  const latest = new Map<bigint, string>();
  for (const row of rows) if (!latest.has(row.lot_id)) latest.set(row.lot_id, row.reason_code);
  return latest;
}

/** 숫자 축에 글자가 섞이면 400 이다 — 넘기면 Prisma 검증 오류가 500 으로 샌다(출고 목록 선례). */
function numeric(name: string, value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const parsed = Number(value);
  if (Number.isInteger(parsed) && parsed >= 0) return parsed;
  throw one(field(name, ERROR_CODE.INVALID, '숫자여야 합니다.'));
}

function number(value: unknown): number | undefined {
  if (value === undefined || value === '') return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function receivingWarehouseId(query: PickingOrderQuery): bigint | undefined {
  const id = numeric('toWarehouseId', query.toWarehouseId);
  return id === undefined ? undefined : BigInt(id);
}

async function receiptWaitingWhere(db: Prisma.TransactionClient, query: PickingOrderQuery, terminal?: TerminalListScope): Promise<Prisma.picking_orderWhereInput> {
  if (query.shopfloorReceiptWaiting !== true && query.shopfloorReceiptWaiting !== 'true') return {};
  return { picking_order_id: { in: await ordersWithUnreceivedIssue(db, terminal) } };
}

/** PDA 자재 입고 배지 — 단말이 부르는 목록(`shopfloorReceiptWaiting` · 자기 창고의 `toWarehouseId`)의 건수. */
export async function shopfloorReceiptOrderCount(db: Prisma.TransactionClient, terminal: TerminalListScope): Promise<number> {
  const query: PickingOrderQuery = { shopfloorReceiptWaiting: true, toWarehouseId: terminal.warehouseId ?? undefined };
  const where = { AND: [pickingOrderWhere(query, terminal), await receiptWaitingWhere(db, query, terminal)] };
  return (await orderedPickings(db, where, query, new Map(), receivingWarehouseId(query))).length;
}

/** 피킹 지시 목록의 조건 — 단말 작업 수가 같은 함수로 센다(배지 = 목록 · omf-all-around#190). */
export function pickingOrderWhere(query: PickingOrderQuery, terminal?: TerminalListScope): Prisma.picking_orderWhereInput {
  const receiving = receivingWarehouseId(query);
  const own = terminal?.warehouseId ?? null;
  return {
    ...filter('assigned_worker_id', numeric('assignedWorkerId', query.assignedWorkerId)),
    AND: [
      filter('warehouse_id', numeric('warehouseId', query.warehouseId)),
      terminal === undefined ? {} : { warehouse: { plant_id: terminal.plantId } },
      // 단말에 창고가 있으면 그 창고의 피킹만(research R-5). 자기 창고로 «올» 요청을 물으면 보낼 창고로 좁히지 않는다.
      own === null || receiving === own ? {} : { warehouse_id: own },
      // 받을 창고는 요청에 있어 `orderedPickings` 가 거른다 — 여기서는 같은 창고 안의 지시서(라인 출고)만 뺀다.
      receiving === undefined ? {} : { source_document_type_code: 'MATERIAL_ISSUE_REQUEST', warehouse_id: { not: receiving } },
      progressWhere(query.progress),
    ],
    // 문자 그대로 건다 — 4값 대조를 걸면 값이 늘 때 목록이 400 을 낸다(출고 목록 선례).
    ...(query.statusCode === undefined ? {} : { status_code: query.statusCode }),
    ...(query.sourceDocumentTypeCode === undefined ? {} : { source_document_type_code: query.sourceDocumentTypeCode }),
    ...filter('source_document_id', numeric('sourceDocumentId', query.sourceDocumentId)),
    ...wholeLotFilter(query.wholeLot),
  };
}

/** `wholeLot` 질의 — 문자 'true'·'false' 만(질의는 문자열로 온다). 다른 값은 400. */
function wholeLotFilter(value: unknown): Prisma.picking_orderWhereInput {
  if (value === undefined || value === '') return {};
  if (value === true || value === 'true') return wholeLotOrderWhere(true);
  if (value === false || value === 'false') return wholeLotOrderWhere(false);
  throw one(field('wholeLot', ERROR_CODE.INVALID, 'true 또는 false 여야 합니다.'));
}
