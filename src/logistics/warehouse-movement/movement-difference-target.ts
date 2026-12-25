import { HttpStatus, NotFoundException } from '@nestjs/common';
import { Prisma, inventory_transaction_line } from '@prisma/client';

import { ContractException, ERROR_CODE, field } from '../../common/errors';
import { lockBalancesInOrder } from '../../core/inventory-posting/balance-lock';

type Tx = Prisma.TransactionClient;

export const IN_TRANSIT = 'IN_TRANSIT';
export type DocumentTypeCode = 'GOODS_ISSUE' | 'STOCK_TRANSFER';

/** 처리할 전표 줄 — 보낸 원장 줄(`originLineId`)의 도착 쪽이 이동 중 행이다. */
export interface Target {
  headerId: bigint;
  documentNo: string;
  versionNo: number;
  itemId: bigint;
  lotId: bigint;
  uomId: bigint;
  sent: Prisma.Decimal;
  received: Prisma.Decimal;
  originLineId: bigint;
  /** 받은 양만 ERP 하루 합산으로 보내는 이동 — ERP 는 남은 양을 아직 보낸 창고에 둔다. 이동 중 출고는 늘 그렇다. */
  movesDaily: boolean;
}

/** 보낸 원장 줄 — 두 끝이 다 있다. */
export type Origin = inventory_transaction_line & {
  from_warehouse_id: bigint; from_location_id: bigint; to_warehouse_id: bigint; to_location_id: bigint;
};

export const stateLocked = (message: string) =>
  new ContractException(HttpStatus.BAD_REQUEST, [{ scope: 'screen', code: ERROR_CODE.STATE_LOCKED, message }]);

/** 전표 줄을 헤더째 잠가 읽는다. 처리할 수 없는 전표면 404 · 400 STATE_LOCKED. */
export function lockTarget(tx: Tx, documentTypeCode: DocumentTypeCode, documentLineId: number | bigint): Promise<Target> {
  return documentTypeCode === 'GOODS_ISSUE' ? issueTarget(tx, documentLineId) : transferTarget(tx, documentLineId);
}

async function issueTarget(tx: Tx, goodsIssueLineId: number | bigint): Promise<Target> {
  const [row] = await tx.$queryRaw<(Omit<Target, 'received' | 'movesDaily'> & { in_transit: boolean; status_code: string; cancelled: boolean })[]>`
    SELECT gi.goods_issue_id AS "headerId", gi.goods_issue_no AS "documentNo", gi.version_no AS "versionNo", gi.in_transit,
           gi.status_code, gi.cancelled_at IS NOT NULL AS cancelled, gil.item_id AS "itemId", gil.lot_id AS "lotId", gil.uom_id AS "uomId",
           gil.issue_qty AS sent, gil.inventory_transaction_line_id AS "originLineId"
      FROM logistics.goods_issue_line gil
      JOIN logistics.goods_issue gi ON gi.goods_issue_id = gil.goods_issue_id
     WHERE gil.goods_issue_line_id = ${goodsIssueLineId}
       FOR UPDATE OF gi`;
  if (row === undefined) throw new NotFoundException('없는 출고 줄입니다.');
  if (row.status_code !== 'POSTED' || row.cancelled) throw stateLocked('확정 상태의 출고만 처리할 수 있습니다.');
  if (!row.in_transit) throw stateLocked('이동 중 재고를 쓰기 전에 확정한 출고라 남은 이동 중 수량이 없습니다.');
  const [{ received }] = await tx.$queryRaw<{ received: Prisma.Decimal | null }[]>`
    SELECT SUM(srl.received_qty) AS received
      FROM logistics.shopfloor_receipt_line srl
      JOIN logistics.shopfloor_receipt sr ON sr.shopfloor_receipt_id = srl.shopfloor_receipt_id
     WHERE srl.goods_issue_line_id = ${goodsIssueLineId} AND sr.status_code <> 'CANCELLED'`;
  return { ...row, sent: new Prisma.Decimal(row.sent), received: new Prisma.Decimal(received ?? 0), movesDaily: true };
}

async function transferTarget(tx: Tx, stockTransferLineId: number | bigint): Promise<Target> {
  const [found] = await tx.$queryRaw<(Omit<Target, 'originLineId'> & { originLineId: bigint | null; statusCode: string })[]>`
    SELECT st.stock_transfer_id AS "headerId", st.stock_transfer_no AS "documentNo", st.version_no AS "versionNo",
           stl.item_id AS "itemId", stl.lot_id AS "lotId", stl.uom_id AS "uomId", stl.shipped_qty AS sent, stl.received_qty AS received,
           stl.issue_transaction_line_id AS "originLineId", st.erp_move_daily AS "movesDaily", st.status_code AS "statusCode"
      FROM logistics.stock_transfer_line stl
      JOIN logistics.stock_transfer st ON st.stock_transfer_id = stl.stock_transfer_id
     WHERE stl.stock_transfer_line_id = ${stockTransferLineId}
       FOR UPDATE OF st`;
  if (found === undefined) throw new NotFoundException('없는 재고 이동 줄입니다.');
  const { statusCode, ...row } = found;
  if (row.originLineId === null) throw stateLocked('반출하지 않은 재고 이동 줄입니다.');
  // 반출을 취소하면 이동 중 재고가 이미 보낸 위치로 돌아가 있다 — 남은 양이 없다.
  if (statusCode === 'CANCELLED') throw stateLocked('보낸 창고가 취소한 이동입니다.');
  return { ...row, originLineId: row.originLineId, sent: new Prisma.Decimal(row.sent), received: new Prisma.Decimal(row.received) };
}

export const lineWhere = (documentTypeCode: DocumentTypeCode, documentLineId: number | bigint) =>
  documentTypeCode === 'GOODS_ISSUE' ? { goods_issue_line_id: BigInt(documentLineId) } : { stock_transfer_line_id: BigInt(documentLineId) };

/** 이미 처리했거나 결재를 기다리는 양 — 반려된 것은 다시 남은 양이다. */
export async function resolvedQty(tx: Tx, documentTypeCode: DocumentTypeCode, documentLineId: number): Promise<Prisma.Decimal> {
  const sum = await tx.in_transit_resolution.aggregate({
    where: { ...lineWhere(documentTypeCode, documentLineId), status_code: { in: ['DONE', 'PENDING_APPROVAL'] } },
    _sum: { qty: true },
  });
  return sum._sum.qty ?? new Prisma.Decimal(0);
}

export async function bumpHeader(tx: Tx, documentTypeCode: DocumentTypeCode, headerId: bigint, appUserId: bigint): Promise<void> {
  const touched = { version_no: { increment: 1 }, updated_by: appUserId };
  if (documentTypeCode === 'GOODS_ISSUE') await tx.goods_issue.update({ where: { goods_issue_id: headerId }, data: touched });
  else await tx.stock_transfer.update({ where: { stock_transfer_id: headerId }, data: touched });
}

export interface Axis {
  legalEntityId: bigint;
  businessUnitId: bigint;
  plantId: bigint;
}

/**
 * 보낸 원장 줄을 읽고 이동 중 행(과 `alsoAt` 자리)을 잠근 뒤 이동 중 재고가 `qty` 이상인지 본다.
 * 코어 전기는 하한을 안 봐 모자라면 트리거가 500 을 낸다 — 여기서 400 으로 막는다.
 */
export async function lockInTransit(
  tx: Tx, target: Target, qty: Prisma.Decimal.Value, alsoAt?: (origin: Origin) => Promise<{ warehouseId: bigint; locationId: bigint }>,
): Promise<{ origin: Origin; axes: Map<bigint, Axis> }> {
  const line = await tx.inventory_transaction_line.findUniqueOrThrow({ where: { inventory_transaction_line_id: target.originLineId } });
  if (line.from_warehouse_id === null || line.from_location_id === null || line.to_warehouse_id === null || line.to_location_id === null) {
    throw new Error(`이동 중 원장 줄에 두 끝이 없다: ${target.originLineId}`);
  }
  const origin = line as Origin;
  const axes = new Map((await tx.warehouse.findMany({
    where: { warehouse_id: { in: [origin.from_warehouse_id, origin.to_warehouse_id] } },
    select: { warehouse_id: true, business_unit_id: true, plant_id: true, plant: { select: { legal_entity_id: true } } },
  })).map((w) => [w.warehouse_id, { legalEntityId: w.plant.legal_entity_id, businessUnitId: w.business_unit_id, plantId: w.plant_id }]));
  const keyOf = (place: { warehouseId: bigint; locationId: bigint }) => ({
    ...(axes.get(place.warehouseId) as Axis), ...place, itemId: target.itemId, lotKey: target.lotId,
  });
  const places = [{ warehouseId: origin.to_warehouse_id, locationId: origin.to_location_id }, ...(alsoAt === undefined ? [] : [await alsoAt(origin)])];
  const rows = await lockBalancesInOrder(tx, places.map(keyOf));
  const moving = rows.find((row) => row.warehouseId === origin.to_warehouse_id && row.locationId === origin.to_location_id
    && row.inventory_status_code === IN_TRANSIT && row.quality_status_code === origin.to_quality_status_code
    && row.ownership_type_code === origin.ownership_type_code && row.owner_partner_id === origin.owner_partner_id);
  if (new Prisma.Decimal(moving?.available_qty ?? 0).lessThan(qty)) {
    throw new ContractException(HttpStatus.BAD_REQUEST, [field('qty', ERROR_CODE.NEGATIVE_BALANCE, '이동 중 재고가 처리할 수량보다 적습니다.')]);
  }
  return { origin, axes };
}

/** 이동 중 행 — 원장 줄의 `from` 쪽. */
export const inTransitSide = (origin: Origin) => ({
  warehouseId: Number(origin.to_warehouse_id), locationId: Number(origin.to_location_id),
  qualityStatusCode: origin.to_quality_status_code as string, inventoryStatusCode: IN_TRANSIT,
});

/** 원장 하나에 줄 하나 — 그 줄 id. */
export async function onlyLineOf(tx: Tx, inventoryTransactionId: bigint, businessDate: string): Promise<bigint> {
  const [line] = await tx.inventory_transaction_line.findMany({
    where: { inventory_transaction_id: inventoryTransactionId, business_date: new Date(`${businessDate}T00:00:00.000Z`) },
    select: { inventory_transaction_line_id: true },
  });
  return line.inventory_transaction_line_id;
}
