import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, field } from '../../common/errors';
import { assertUpdated } from '../../common/optimistic-lock';
import { InventoryPostingService } from '../../core/inventory-posting';
import { lockBalancesInOrder } from '../../core/inventory-posting/balance-lock';
import { PrismaService } from '../../prisma/prisma.service';

type Tx = Prisma.TransactionClient;

export interface MovementDifferenceResolve {
  documentTypeCode: 'GOODS_ISSUE' | 'STOCK_TRANSFER';
  documentLineId: number;
  versionNo: number;
  resolutionCode: 'LOST' | 'RETURN_TO_SENDER';
  qty: number;
  reason: string;
  businessDate: string;
  occurredAt: string;
}

export interface MovementDifferenceResolved {
  resolutionId: number;
  approvalRequestNo: string | null;
}

const IN_TRANSIT = 'IN_TRANSIT';
const RESOLUTION = 'IN_TRANSIT_RESOLUTION';
/** ERP 송신 거래 유형(`erp-stock-send.ts`)이 아니다 — 보낸 창고로 되돌림은 ERP 로 보내지 않는다(사용자 결정 2026-12-20). */
const RETURN_TRANSACTION = 'IN_TRANSIT_RETURN';

/** 처리할 전표 줄 — 보낸 원장 줄(`origin`)의 도착 쪽이 이동 중 행이다. */
interface Target {
  headerId: bigint;
  documentNo: string;
  versionNo: number;
  itemId: bigint;
  lotId: bigint;
  uomId: bigint;
  sent: Prisma.Decimal;
  received: Prisma.Decimal;
  originLineId: bigint;
}

const stateLocked = (message: string) => new ContractException(HttpStatus.BAD_REQUEST, [{ scope: 'screen', code: ERROR_CODE.STATE_LOCKED, message }]);

/**
 * 남은 이동 중 수량 처리(A7 · 사용자 결정 2026-12-20 · 2026-12-21). RETURN_TO_SENDER 는 바로 보낸 LOT 의 원래 자리로 되돌린다.
 * 남은 양 = 보낸 − 받은 − 처리 끝남 − 결재 대기 — 결재를 기다리는 양은 다시 처리할 수 없다.
 */
@Injectable()
export class MovementDifferenceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly posting: InventoryPostingService,
  ) {}

  async resolve(body: MovementDifferenceResolve, appUserId: number): Promise<MovementDifferenceResolved> {
    if (body.resolutionCode === 'LOST') {
      throw new ContractException(HttpStatus.BAD_REQUEST, [field('resolutionCode', ERROR_CODE.INVALID, '파손·분실 처리는 아직 열지 않았습니다.')]);
    }
    return this.prisma.$transaction(async (tx) => {
      const target = body.documentTypeCode === 'GOODS_ISSUE' ? await issueTarget(tx, body.documentLineId) : await transferTarget(tx, body.documentLineId);
      if (target.versionNo !== body.versionNo) assertUpdated(0);
      const left = target.sent.minus(target.received).minus(await resolvedQty(tx, body));
      if (new Prisma.Decimal(body.qty).greaterThan(left)) {
        throw new ContractException(HttpStatus.BAD_REQUEST, [field('qty', ERROR_CODE.RANGE, `남은 이동 중 수량(${left.toString()})보다 많이 처리할 수 없습니다.`)]);
      }
      const [{ id }] = await tx.$queryRaw<{ id: bigint }[]>`
        SELECT nextval(pg_get_serial_sequence('logistics.in_transit_resolution', 'in_transit_resolution_id')) AS id`;
      const ledgerLineId = await this.postReturn(tx, target, body, id, appUserId);
      await tx.in_transit_resolution.create({
        data: {
          in_transit_resolution_id: id,
          ...(body.documentTypeCode === 'GOODS_ISSUE'
            ? { goods_issue_line_id: BigInt(body.documentLineId) }
            : { stock_transfer_line_id: BigInt(body.documentLineId) }),
          resolution_code: body.resolutionCode, qty: body.qty, reason: body.reason, status_code: 'DONE',
          resolved_at: new Date(), inventory_transaction_line_id: ledgerLineId, created_by: BigInt(appUserId), updated_by: BigInt(appUserId),
        },
      });
      const touched = { version_no: { increment: 1 }, updated_by: BigInt(appUserId) };
      if (body.documentTypeCode === 'GOODS_ISSUE') await tx.goods_issue.update({ where: { goods_issue_id: target.headerId }, data: touched });
      else await tx.stock_transfer.update({ where: { stock_transfer_id: target.headerId }, data: touched });
      return { resolutionId: Number(id), approvalRequestNo: null };
    });
  }

  /** 이동 중 행 → 보낸 원장 줄의 출발 자리 · 상태. 그 위치를 못 쓰면 보낸 창고의 적치 대기. 옮긴 원장 줄 id. */
  private async postReturn(tx: Tx, target: Target, body: MovementDifferenceResolve, resolutionId: bigint, appUserId: number): Promise<bigint> {
    const origin = await tx.inventory_transaction_line.findUniqueOrThrow({ where: { inventory_transaction_line_id: target.originLineId } });
    if (origin.from_warehouse_id === null || origin.from_location_id === null || origin.to_warehouse_id === null || origin.to_location_id === null) {
      throw new Error(`이동 중 원장 줄에 두 끝이 없다: ${target.originLineId}`);
    }
    const back = await backLocation(tx, origin.from_warehouse_id, origin.from_location_id);
    const axes = new Map((await tx.warehouse.findMany({
      where: { warehouse_id: { in: [origin.from_warehouse_id, origin.to_warehouse_id] } },
      select: { warehouse_id: true, business_unit_id: true, plant_id: true, plant: { select: { legal_entity_id: true } } },
    })).map((w) => [w.warehouse_id, { legalEntityId: w.plant.legal_entity_id, businessUnitId: w.business_unit_id, plantId: w.plant_id }]));
    const keyOf = (warehouseId: bigint, locationId: bigint) => ({
      ...(axes.get(warehouseId) as { legalEntityId: bigint; businessUnitId: bigint; plantId: bigint }),
      warehouseId, locationId, itemId: target.itemId, lotKey: target.lotId,
    });
    const rows = await lockBalancesInOrder(tx, [keyOf(origin.to_warehouse_id, origin.to_location_id), keyOf(origin.from_warehouse_id, back)]);
    const moving = rows.find((row) => row.warehouseId === origin.to_warehouse_id && row.locationId === origin.to_location_id
      && row.inventory_status_code === IN_TRANSIT && row.quality_status_code === origin.to_quality_status_code
      && row.ownership_type_code === origin.ownership_type_code && row.owner_partner_id === origin.owner_partner_id);
    if (new Prisma.Decimal(moving?.available_qty ?? 0).lessThan(body.qty)) {
      throw new ContractException(HttpStatus.BAD_REQUEST, [field('qty', ERROR_CODE.NEGATIVE_BALANCE, '이동 중 재고가 처리할 수량보다 적습니다.')]);
    }

    const posted = await this.posting.post(tx, {
      businessDate: body.businessDate,
      occurredAt: new Date(body.occurredAt),
      transactionTypeCode: RETURN_TRANSACTION,
      transactionNo: `${target.documentNo}-R${resolutionId}`,
      statusCode: 'POSTED',
      plantId: Number((axes.get(origin.from_warehouse_id) as { plantId: bigint }).plantId),
      sourceDocumentTypeCode: RESOLUTION,
      sourceDocumentId: Number(resolutionId),
      idempotencyKey: `${RESOLUTION}:${resolutionId}`,
      createdBy: appUserId,
      lines: [{
        itemId: Number(target.itemId), lotId: Number(target.lotId), qty: body.qty, uomId: Number(target.uomId),
        from: {
          warehouseId: Number(origin.to_warehouse_id), locationId: Number(origin.to_location_id),
          qualityStatusCode: origin.to_quality_status_code as string, inventoryStatusCode: IN_TRANSIT,
        },
        to: {
          warehouseId: Number(origin.from_warehouse_id), locationId: Number(back),
          qualityStatusCode: origin.from_quality_status_code as string, inventoryStatusCode: origin.from_inventory_status_code as string,
        },
        ownershipTypeCode: origin.ownership_type_code,
        ...(origin.owner_partner_id === null ? {} : { ownerPartnerId: Number(origin.owner_partner_id) }),
      }],
    });
    const [line] = await tx.inventory_transaction_line.findMany({
      where: { inventory_transaction_id: posted.inventoryTransactionId, business_date: new Date(`${body.businessDate}T00:00:00.000Z`) },
      select: { inventory_transaction_line_id: true },
    });
    return line.inventory_transaction_line_id;
  }
}

async function issueTarget(tx: Tx, goodsIssueLineId: number): Promise<Target> {
  const [row] = await tx.$queryRaw<(Omit<Target, 'received'> & { in_transit: boolean; status_code: string; cancelled: boolean })[]>`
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
  return { ...row, sent: new Prisma.Decimal(row.sent), received: new Prisma.Decimal(received ?? 0) };
}

async function transferTarget(tx: Tx, stockTransferLineId: number): Promise<Target> {
  const [row] = await tx.$queryRaw<(Omit<Target, 'originLineId'> & { originLineId: bigint | null })[]>`
    SELECT st.stock_transfer_id AS "headerId", st.stock_transfer_no AS "documentNo", st.version_no AS "versionNo",
           stl.item_id AS "itemId", stl.lot_id AS "lotId", stl.uom_id AS "uomId", stl.shipped_qty AS sent, stl.received_qty AS received,
           stl.issue_transaction_line_id AS "originLineId"
      FROM logistics.stock_transfer_line stl
      JOIN logistics.stock_transfer st ON st.stock_transfer_id = stl.stock_transfer_id
     WHERE stl.stock_transfer_line_id = ${stockTransferLineId}
       FOR UPDATE OF st`;
  if (row === undefined) throw new NotFoundException('없는 재고 이동 줄입니다.');
  if (row.originLineId === null) throw stateLocked('반출하지 않은 재고 이동 줄입니다.');
  return { ...row, originLineId: row.originLineId, sent: new Prisma.Decimal(row.sent), received: new Prisma.Decimal(row.received) };
}

/** 이미 처리했거나 결재를 기다리는 양 — 반려된 것은 다시 남은 양이다. */
async function resolvedQty(tx: Tx, body: MovementDifferenceResolve): Promise<Prisma.Decimal> {
  const line = body.documentTypeCode === 'GOODS_ISSUE'
    ? { goods_issue_line_id: BigInt(body.documentLineId) }
    : { stock_transfer_line_id: BigInt(body.documentLineId) };
  const sum = await tx.in_transit_resolution.aggregate({ where: { ...line, status_code: { in: ['DONE', 'PENDING_APPROVAL'] } }, _sum: { qty: true } });
  return sum._sum.qty ?? new Prisma.Decimal(0);
}

/** 보낸 LOT 의 원래 위치 — 삭제·사용 중지면 보낸 창고의 적치 대기(사용자 결정 2026-12-20). */
async function backLocation(tx: Tx, warehouseId: bigint, locationId: bigint): Promise<bigint> {
  const original = await tx.location.findUnique({ where: { location_id: locationId }, select: { is_active: true, is_deleted: true } });
  if (original !== null && original.is_active && !original.is_deleted) return locationId;
  const staging = await tx.location.findFirst({ where: { warehouse_id: warehouseId, system_role_code: 'PUTAWAY_STAGING' }, select: { location_id: true } });
  if (staging === null) throw new Error(`적치 대기 위치가 없는 창고: ${warehouseId}`);
  return staging.location_id;
}
