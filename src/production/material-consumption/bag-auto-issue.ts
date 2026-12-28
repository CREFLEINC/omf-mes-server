import { Prisma } from '@prisma/client';

import { ERROR_CODE, field, one } from '../../common/errors';
import { DocumentStateService } from '../../core/document-state';
import { InventoryPostingService } from '../../core/inventory-posting';
import type { PostingLine } from '../../core/inventory-posting';
import { NumberingService } from '../../core/numbering';
import { createIssue } from '../../logistics/goods-issue/issue-create';
import { finalizeIssue } from '../../logistics/goods-issue/issue-finalize';
import { lockLotInWarehouse } from '../../logistics/picking/whole-lot/lot-balances';
import { MATERIAL_RETURN_DOCUMENT, RETURN_RECEIVED } from '../material-return/material-return.constants';
import { attributionOf, issueCandidates, latestWorkOrderIssues } from '../material-return/return-attribution';
import { remainingQty } from '../work-order/close-adjustment/close-adjustment-rules';
import { IssuedLot } from '../work-order/issued-lots';
import { OpenRequestLine } from './open-request-fill';

/**
 * PDA 출고 없이 가져다 쓴 생산 창고 봉지의 투입(사용자 결정 2026-12-23) — 투입과 같은 트랜잭션에서 그 봉지를 이 W/O 로 출고하고,
 * 이 W/O 의 안 쓴 봉지를 그만큼 생산 창고로 되돌린다. 요청 · 피킹 · 출고를 PDA 가 만드는 것과 같은 모양으로 남겨
 * 최종 마감 · 반납 · ERP 소모가 그대로 읽는다. 원래 출고 요청에 남은 양이 있으면 그 줄을 채우고(`open-request-fill.ts`), 없거나 봉지를
 * 맞바꾸는 것이면 요청을 새로 하나 만든다.
 */
type Tx = Prisma.TransactionClient;
const PRODUCTION_ISSUE = 'PRODUCTION';
const PICKING_ORDER = 'PICKING_ORDER';
export const AUTO_ISSUE_REMARK = '투입 스캔으로 자동 출고';

/** 잠그기 전에 받아 둔 번호 — 채번은 트랜잭션 밖이다(결번 허용). */
export interface AutoIssueNumbers { request: string; picking: string; issue: string; materialReturn: string }

export async function autoIssueNumbers(numbering: NumberingService, plantId: bigint, businessDate: string): Promise<AutoIssueNumbers> {
  const next = (document: string) => numbering.next(document, plantId, businessDate);
  return {
    request: await next('MATERIAL_ISSUE_REQUEST'), picking: await next(PICKING_ORDER), issue: await next('GOODS_ISSUE'),
    materialReturn: await next(MATERIAL_RETURN_DOCUMENT),
  };
}

export interface AutoIssueInput {
  workOrderId: bigint;
  bag: { lot_id: bigint; item_id: bigint; uom_id: bigint };
  warehouseId: bigint;
  plantId: bigint;
  consumptionId: bigint;
  numbers: AutoIssueNumbers;
  businessDate: string;
  occurredAt: Date;
  workerId: bigint;
  appUserId: number | undefined;
  terminal: boolean;
}
export interface AutoIssueDeps { posting: InventoryPostingService; documentState: DocumentStateService }

/** 그 봉지의 생산 창고 재고를 통째로 이 W/O 에 출고한다. 출고한 양과 봉지가 있던 위치를 준다. */
export async function issueBag(tx: Tx, deps: AutoIssueDeps, input: AutoIssueInput, target: OpenRequestLine | null): Promise<{ qty: Prisma.Decimal; locationId: bigint }> {
  const { bag, warehouseId, numbers } = input;
  const createdBy = input.appUserId === undefined ? null : BigInt(input.appUserId);
  const { pickable } = await lockLotInWarehouse(tx, { itemId: bag.item_id, lotId: bag.lot_id, warehouseId });
  if (pickable.length === 0) throw one(field('lotId', ERROR_CODE.STATE_LOCKED, '그사이 이 자재의 상태가 바뀌었습니다. 다시 스캔하세요.'));
  const byLocation = new Map<bigint, Prisma.Decimal>();
  for (const row of pickable) byLocation.set(row.locationId, (byLocation.get(row.locationId) ?? new Prisma.Decimal(0)).plus(row.available_qty as Prisma.Decimal));
  const qty = [...byLocation.values()].reduce((sum, value) => sum.plus(value), new Prisma.Decimal(0));

  const { requestId, requestLineId } = target ?? await createRequest(tx, input, qty, createdBy);
  const order = await tx.picking_order.create({
    data: {
      picking_order_no: numbers.picking, picking_type_code: 'MATERIAL', source_document_type_code: 'MATERIAL_ISSUE_REQUEST', whole_lot: true,
      source_document_id: requestId, warehouse_id: warehouseId, status_code: 'REGISTERED', created_by: createdBy,
      picking_line: { create: [...byLocation].map(([locationId, picked], index) => ({
        line_no: index + 1, item_id: bag.item_id, lot_id: bag.lot_id, location_id: locationId, planned_qty: picked, picked_qty: picked, uom_id: bag.uom_id,
        status_code: 'REGISTERED', recommended: false, material_issue_request_line_id: requestLineId, created_by: createdBy,
      })) },
    },
    include: { picking_line: { orderBy: { line_no: 'asc' } } },
  });
  await deps.posting.pick(tx, pickable.map((row) => ({
    dimension: {
      legalEntityId: row.legalEntityId, businessUnitId: row.businessUnitId, plantId: row.plantId, warehouseId: row.warehouseId, locationId: row.locationId,
      itemId: row.itemId, lotId: row.lotId, qualityStatusCode: row.quality_status_code, inventoryStatusCode: row.inventory_status_code,
      ownershipTypeCode: row.ownership_type_code, ownerPartnerId: row.owner_partner_id,
    },
    delta: new Prisma.Decimal(row.available_qty as Prisma.Decimal), inventoryReservationId: null, field: 'lotId',
  })));
  const source = {
    issueTypeCode: PRODUCTION_ISSUE, sourceDocumentTypeCode: PICKING_ORDER, sourceDocumentId: order.picking_order_id, sourceWarehouseId: warehouseId,
    destinationTypeCode: null, destinationId: null,
  };
  const { issue, lines } = await createIssue(tx, {
    ...source, goodsIssueNo: numbers.issue, issuedAt: input.occurredAt, remarks: AUTO_ISSUE_REMARK, createdBy,
    lines: order.picking_line.map((line) => ({
      pickingLineId: line.picking_line_id, itemId: line.item_id, lotId: line.lot_id, issueQty: line.picked_qty, uomId: line.uom_id, sourceLocationId: line.location_id,
    })),
  });
  await tx.goods_issue.update({ where: { goods_issue_id: issue.goods_issue_id }, data: { auto_consumption_id: input.consumptionId } });
  await finalizeIssue(tx, deps.posting, deps.documentState, {
    header: { ...source, goodsIssueId: issue.goods_issue_id, goodsIssueNo: numbers.issue }, lines, businessDate: input.businessDate, occurredAt: input.occurredAt,
  }, { kind: 'WHOLE_LOT', appUserId: input.appUserId });
  return { qty, locationId: order.picking_line[0].location_id };
}

async function createRequest(
  tx: Tx, input: AutoIssueInput, qty: Prisma.Decimal, createdBy: bigint | null,
): Promise<{ requestId: bigint; requestLineId: bigint }> {
  const { bag, numbers } = input;
  const request = await tx.material_issue_request.create({
    data: {
      issue_request_no: numbers.request, work_order_id: input.workOrderId, status_code: 'REGISTERED', source_warehouse_id: input.warehouseId, whole_lot: true,
      issue_work_date: new Date(`${input.businessDate}T00:00:00.000Z`), released_at: new Date(), remarks: AUTO_ISSUE_REMARK, requested_by: createdBy, created_by: createdBy,
      material_issue_request_line: { create: [{ line_no: 1, item_id: bag.item_id, requested_qty: qty, uom_id: bag.uom_id, whole_lot: true, created_by: createdBy }] },
    },
    include: { material_issue_request_line: true },
  });
  return { requestId: request.material_issue_request_id, requestLineId: request.material_issue_request_line[0].material_issue_request_line_id };
}

/** 안 쓴 봉지를 `qty` 만큼 원래 있던 위치로 되돌린다. 그 위치를 이제 쓸 수 없으면 스캔한 봉지가 있던 자리에 둔다. */
export async function returnSpares(
  tx: Tx, posting: InventoryPostingService, input: AutoIssueInput, spares: readonly IssuedLot[], qty: Prisma.Decimal, fallbackLocationId: bigint,
): Promise<void> {
  const issues = latestWorkOrderIssues(await issueCandidates(tx, spares.map((lot) => lot.lotId)));
  const parts: { lotId: bigint; qty: Prisma.Decimal; goodsIssueLineId: bigint }[] = [];
  let need = qty;
  for (const lot of spares) {
    const issue = issues.get(lot.lotId);
    if (issue === undefined || need.lessThanOrEqualTo(0)) continue;
    const part = Prisma.Decimal.min(need, remainingQty(lot.tally));
    parts.push({ lotId: lot.lotId, qty: part, goodsIssueLineId: issue.goodsIssueLineId });
    need = need.minus(part);
  }
  if (parts.length === 0) return;

  const issued = await tx.goods_issue_line.findMany({
    where: { goods_issue_line_id: { in: parts.map((part) => part.goodsIssueLineId) } }, select: { goods_issue_line_id: true, source_location_id: true },
  });
  const usable = await tx.location.findMany({
    where: {
      location_id: { in: [...issued.map((line) => line.source_location_id), fallbackLocationId] }, is_active: true,
      warehouse: { is_active: true, warehouse_type_code: 'PRODUCTION' }, child_locations: { none: { is_active: true } },
      OR: [{ item_restricted: false }, { location_item: { some: { item_id: input.bag.item_id } } }],
    },
    select: { location_id: true, warehouse_id: true },
  });
  const warehouseOf = new Map(usable.map((row) => [row.location_id, row.warehouse_id]));
  const sourceOf = new Map(issued.map((line) => [line.goods_issue_line_id, line.source_location_id]));
  const placeOf = (goodsIssueLineId: bigint) => {
    const source = sourceOf.get(goodsIssueLineId) as bigint;
    return warehouseOf.has(source) ? source : fallbackLocationId;
  };

  const createdBy = input.appUserId === undefined ? null : BigInt(input.appUserId);
  const businessDate = new Date(`${input.businessDate}T00:00:00.000Z`);
  const header = await tx.material_return.create({
    data: {
      material_return_no: input.numbers.materialReturn, destination_warehouse_id: warehouseOf.get(placeOf(parts[0].goodsIssueLineId)) ?? input.warehouseId,
      status_code: RETURN_RECEIVED, requested_at: input.occurredAt, received_at: input.occurredAt, business_date: businessDate,
      terminal_kind_code: input.terminal ? 'POP' : null, received_by: input.workerId, created_by: createdBy, auto_consumption_id: input.consumptionId,
    },
  });
  const lines: PostingLine[] = parts.map((part) => {
    const locationId = placeOf(part.goodsIssueLineId);
    return {
      itemId: Number(input.bag.item_id), lotId: Number(part.lotId), qty: part.qty.toNumber(), uomId: Number(input.bag.uom_id), ownershipTypeCode: 'OWNED',
      to: {
        warehouseId: Number(warehouseOf.get(locationId) ?? input.warehouseId), locationId: Number(locationId),
        qualityStatusCode: 'NORMAL', inventoryStatusCode: 'AVAILABLE',
      },
    };
  });
  const posted = await posting.post(tx, {
    businessDate: input.businessDate, occurredAt: input.occurredAt, transactionTypeCode: MATERIAL_RETURN_DOCUMENT, transactionNo: input.numbers.materialReturn,
    statusCode: 'POSTED', plantId: Number(input.plantId), sourceDocumentTypeCode: MATERIAL_RETURN_DOCUMENT, sourceDocumentId: Number(header.material_return_id),
    idempotencyKey: `${MATERIAL_RETURN_DOCUMENT}:${input.numbers.materialReturn}`,
    ...(input.appUserId === undefined ? {} : { createdBy: input.appUserId }), lines,
  });
  const ledger = await tx.inventory_transaction_line.findMany({
    where: { inventory_transaction_id: posted.inventoryTransactionId, business_date: businessDate },
    orderBy: { line_no: 'asc' }, select: { inventory_transaction_line_id: true },
  });
  if (ledger.length !== parts.length) throw new Error(`원장 라인 수가 다르다: ${ledger.length} ≠ ${parts.length}`);
  const attribution = attributionOf(input.workOrderId, false, false);
  await tx.material_return_line.createMany({
    data: parts.map((part, index) => ({
      material_return_id: header.material_return_id, line_no: index + 1, item_id: input.bag.item_id, lot_id: part.lotId, return_qty: part.qty,
      uom_id: input.bag.uom_id, work_order_id: attribution.workOrderId, goods_issue_line_id: part.goodsIssueLineId, attribution_code: attribution.attributionCode,
      destination_location_id: placeOf(part.goodsIssueLineId), inventory_transaction_line_id: ledger[index].inventory_transaction_line_id, created_by: createdBy,
    })),
  });
}
