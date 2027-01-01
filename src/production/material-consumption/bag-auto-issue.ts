import { Prisma } from '@prisma/client';

import { ERROR_CODE, field, one } from '../../common/errors';
import { DocumentStateService } from '../../core/document-state';
import { InventoryPostingService } from '../../core/inventory-posting';
import { NumberingService } from '../../core/numbering';
import { createIssue } from '../../logistics/goods-issue/issue-create';
import { finalizeIssue } from '../../logistics/goods-issue/issue-finalize';
import { lockLotInWarehouse } from '../../logistics/picking/whole-lot/lot-balances';
import { OpenRequestLine } from './open-request-fill';

/**
 * PDA 출고 없이 가져다 쓴 생산 창고 봉지의 투입(사용자 결정 2026-12-23 · 2027-01-01) — 투입과 같은 트랜잭션에서 그 봉지를 이 W/O 로 출고한다.
 * 요청 · 피킹 · 출고를 PDA 가 만드는 것과 같은 모양으로 남겨 최종 마감 · 반납 · ERP 소모가 그대로 읽는다.
 * 원래 출고 요청에 남은 양이 있으면 그 줄을 채우고(`open-request-fill.ts`), 없으면 요청을 새로 하나 만든다.
 */
type Tx = Prisma.TransactionClient;
const PRODUCTION_ISSUE = 'PRODUCTION';
const PICKING_ORDER = 'PICKING_ORDER';
export const AUTO_ISSUE_REMARK = '투입 스캔으로 자동 출고';

/** 잠그기 전에 받아 둔 번호 — 채번은 트랜잭션 밖이다(결번 허용). */
export interface AutoIssueNumbers { request: string; picking: string; issue: string }

export async function autoIssueNumbers(numbering: NumberingService, plantId: bigint, businessDate: string): Promise<AutoIssueNumbers> {
  const next = (document: string) => numbering.next(document, plantId, businessDate);
  return {
    request: await next('MATERIAL_ISSUE_REQUEST'), picking: await next(PICKING_ORDER), issue: await next('GOODS_ISSUE'),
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
  appUserId: number | undefined;
}
export interface AutoIssueDeps { posting: InventoryPostingService; documentState: DocumentStateService }

/** 그 봉지의 생산 창고 재고를 통째로 이 W/O 에 출고한다. */
export async function issueBag(tx: Tx, deps: AutoIssueDeps, input: AutoIssueInput, target: OpenRequestLine | null): Promise<void> {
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
