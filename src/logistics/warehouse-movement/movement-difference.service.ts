import { HttpStatus, Injectable, OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, field } from '../../common/errors';
import { assertUpdated } from '../../common/optimistic-lock';
import { ApprovalService } from '../../core/approval';
import { InventoryPostingService, movedToErp } from '../../core/inventory-posting';
import { NumberingService } from '../../core/numbering';
import { plantToday, siteToday } from '../../planning/routing/routing.service';
import { PrismaService } from '../../prisma/prisma.service';
import {
  DocumentTypeCode, Target, bumpHeader, inTransitSide, lineWhere, lockInTransit, lockTarget, onlyLineOf, resolvedQty,
} from './movement-difference-target';

type Tx = Prisma.TransactionClient;

export interface MovementDifferenceResolve {
  documentTypeCode: DocumentTypeCode;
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

const RESOLUTION = 'IN_TRANSIT_RESOLUTION';
/** 파손·분실은 재고 조정과 같은 결재선이다(사용자 결정 2026-12-20) — 대상 유형으로 후처리를 가른다. */
const LOSS_APPROVAL_TYPE = 'INVENTORY_ADJUSTMENT';
/** ERP 로 보낸다(`erp-stock-send.ts`) — 분실은 기타출고(`other-issue.send.ts`), 되돌림은 반출 때 보낸 이동만 재고이동. */
const RETURN_TRANSACTION = 'IN_TRANSIT_RETURN';
const LOSS_TRANSACTION = 'IN_TRANSIT_LOSS';

/**
 * 남은 이동 중 수량 처리(A7 · 사용자 결정 2026-12-20 · 2026-12-21). RETURN_TO_SENDER 는 바로 보낸 LOT 의 원래 자리로 되돌리고,
 * LOST 는 결재를 올려 마지막 승인 때 이동 중에서 뺀다. 남은 양 = 보낸 − 받은 − 처리 끝남 − 결재 대기.
 */
@Injectable()
export class MovementDifferenceService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly posting: InventoryPostingService,
    private readonly approvals: ApprovalService,
    private readonly numbering: NumberingService,
  ) {}

  onModuleInit(): void {
    this.approvals.onFinalApproval(LOSS_APPROVAL_TYPE, RESOLUTION, (tx, id, actor, decidedAt) => this.postLoss(tx, id, actor, decidedAt));
    this.approvals.onRejected(LOSS_APPROVAL_TYPE, RESOLUTION, (tx, id, actor) => this.rejectLoss(tx, id, actor));
  }

  async resolve(body: MovementDifferenceResolve, appUserId: number): Promise<MovementDifferenceResolved> {
    // ⛔ 채번은 트랜잭션을 열기 «전»에 — 채번이 자기 트랜잭션을 연다(I-2.md R-2).
    const approvalRequestNo = body.resolutionCode === 'LOST' ? await this.numbering.next('APPROVAL_REQUEST', null, siteToday()) : null;
    return this.prisma.$transaction(async (tx) => {
      const target = await lockTarget(tx, body.documentTypeCode, body.documentLineId);
      if (target.versionNo !== body.versionNo) assertUpdated(0);
      const left = target.sent.minus(target.received).minus(await resolvedQty(tx, body.documentTypeCode, body.documentLineId));
      if (new Prisma.Decimal(body.qty).greaterThan(left)) {
        throw new ContractException(HttpStatus.BAD_REQUEST, [field('qty', ERROR_CODE.RANGE, `남은 이동 중 수량(${left.toString()})보다 많이 처리할 수 없습니다.`)]);
      }
      const [{ id }] = await tx.$queryRaw<{ id: bigint }[]>`
        SELECT nextval(pg_get_serial_sequence('logistics.in_transit_resolution', 'in_transit_resolution_id')) AS id`;
      const record = {
        in_transit_resolution_id: id, ...lineWhere(body.documentTypeCode, body.documentLineId),
        resolution_code: body.resolutionCode, qty: body.qty, reason: body.reason, created_by: BigInt(appUserId), updated_by: BigInt(appUserId),
      };
      if (approvalRequestNo === null) {
        const ledgerLineId = await this.postReturn(tx, target, body, id, appUserId);
        await tx.in_transit_resolution.create({ data: { ...record, status_code: 'DONE', resolved_at: new Date(), inventory_transaction_line_id: ledgerLineId } });
      } else {
        // 결재를 올릴 때도 이동 중 재고가 있는지 본다 — 없는 양을 결재에 올리지 않는다.
        await lockInTransit(tx, target, body.qty);
        const { approvalRequestId } = await this.approvals.request(tx, {
          approvalRequestNo, approvalTypeCode: LOSS_APPROVAL_TYPE, targetTypeCode: RESOLUTION, targetId: id,
          businessUnitId: null, requestedBy: BigInt(appUserId), reason: body.reason,
        });
        await tx.in_transit_resolution.create({ data: { ...record, status_code: 'PENDING_APPROVAL', approval_request_id: approvalRequestId } });
      }
      await bumpHeader(tx, body.documentTypeCode, target.headerId, BigInt(appUserId));
      return { resolutionId: Number(id), approvalRequestNo };
    });
  }

  /** 이동 중 행 → 보낸 원장 줄의 출발 자리 · 상태. 그 위치를 못 쓰면 보낸 창고의 적치 대기. 옮긴 원장 줄 id. */
  private async postReturn(tx: Tx, target: Target, body: MovementDifferenceResolve, resolutionId: bigint, appUserId: number): Promise<bigint> {
    let back = 0n;
    const { origin, axes } = await lockInTransit(tx, target, body.qty, async (o) => {
      back = await backLocation(tx, o.from_warehouse_id, o.from_location_id);
      return { warehouseId: o.from_warehouse_id, locationId: back };
    });
    const posted = await this.posting.post(tx, {
      businessDate: body.businessDate,
      occurredAt: new Date(body.occurredAt),
      transactionTypeCode: RETURN_TRANSACTION,
      transactionNo: `${target.documentNo}-R${resolutionId}`,
      statusCode: 'POSTED',
      plantId: Number(axes.get(origin.from_warehouse_id)?.plantId),
      sourceDocumentTypeCode: RESOLUTION,
      sourceDocumentId: Number(resolutionId),
      idempotencyKey: `${RESOLUTION}:${resolutionId}`,
      createdBy: appUserId,
      // 반출 때 ERP 로 보낸 이동만 받을 창고 → 보낸 창고로 되돌려 보낸다. 받은 양만 보내는 이동(하루 합산)과 공장간 반송은
      // 보낸 적이 없어 ERP 가 아직 보낸 창고에 둔다 — 되돌릴 것이 없다.
      ...((await movedToErp(tx, origin.inventory_transaction_id)) ? {} : { erpMove: false }),
      lines: [{
        itemId: Number(target.itemId), lotId: Number(target.lotId), qty: body.qty, uomId: Number(target.uomId),
        from: inTransitSide(origin),
        to: {
          warehouseId: Number(origin.from_warehouse_id), locationId: Number(back),
          qualityStatusCode: origin.from_quality_status_code as string, inventoryStatusCode: origin.from_inventory_status_code as string,
        },
        ownershipTypeCode: origin.ownership_type_code,
        ...(origin.owner_partner_id === null ? {} : { ownerPartnerId: Number(origin.owner_partner_id) }),
      }],
    });
    return onlyLineOf(tx, posted.inventoryTransactionId, body.businessDate);
  }

  /**
   * 마지막 승인 — 이동 중에서 뺀다. 업무일은 결재가 끝난 날(보낸 창고 공장 현지)이다 — 재고 직접 등록과 같다(사용자 결정 2026-12-21).
   * 그사이 받아서 이동 중 재고가 모자라면 승인도 되돌아간다.
   */
  private async postLoss(tx: Tx, resolutionId: bigint, actor: bigint, decidedAt: Date): Promise<void> {
    const resolution = await pendingResolution(tx, resolutionId);
    const { documentTypeCode, documentLineId } = documentOf(resolution);
    const target = await lockTarget(tx, documentTypeCode, documentLineId);
    const { origin, axes } = await lockInTransit(tx, target, resolution.qty);
    const plantId = axes.get(origin.from_warehouse_id)?.plantId as bigint;
    const businessDate = await plantToday(tx, plantId, decidedAt);
    const posted = await this.posting.post(tx, {
      businessDate,
      occurredAt: decidedAt,
      transactionTypeCode: LOSS_TRANSACTION,
      transactionNo: `${target.documentNo}-L${resolutionId}`,
      statusCode: 'POSTED',
      plantId: Number(plantId),
      sourceDocumentTypeCode: RESOLUTION,
      sourceDocumentId: Number(resolutionId),
      idempotencyKey: `${RESOLUTION}:${resolutionId}`,
      createdBy: Number(actor),
      lines: [{
        itemId: Number(target.itemId), lotId: Number(target.lotId), qty: resolution.qty.toNumber(), uomId: Number(target.uomId),
        from: inTransitSide(origin),
        ownershipTypeCode: origin.ownership_type_code,
        ...(origin.owner_partner_id === null ? {} : { ownerPartnerId: Number(origin.owner_partner_id) }),
      }],
    });
    await tx.in_transit_resolution.update({
      where: { in_transit_resolution_id: resolutionId },
      data: {
        status_code: 'DONE', resolved_at: decidedAt, inventory_transaction_line_id: await onlyLineOf(tx, posted.inventoryTransactionId, businessDate),
        updated_by: actor, version_no: { increment: 1 },
      },
    });
    await bumpHeader(tx, documentTypeCode, target.headerId, actor);
  }

  /** 반려 — 그 양은 다시 남은 이동 중이 된다. */
  private async rejectLoss(tx: Tx, resolutionId: bigint, actor: bigint): Promise<void> {
    const resolution = await pendingResolution(tx, resolutionId);
    const { documentTypeCode, documentLineId } = documentOf(resolution);
    const target = await lockTarget(tx, documentTypeCode, documentLineId);
    await tx.in_transit_resolution.update({
      where: { in_transit_resolution_id: resolutionId },
      data: { status_code: 'REJECTED', updated_by: actor, version_no: { increment: 1 } },
    });
    await bumpHeader(tx, documentTypeCode, target.headerId, actor);
  }
}

async function pendingResolution(tx: Tx, resolutionId: bigint) {
  const resolution = await tx.in_transit_resolution.findUniqueOrThrow({ where: { in_transit_resolution_id: resolutionId } });
  if (resolution.status_code !== 'PENDING_APPROVAL') throw new Error(`결재 대기가 아닌 처리: ${resolutionId} ${resolution.status_code}`);
  return resolution;
}

function documentOf(resolution: { goods_issue_line_id: bigint | null; stock_transfer_line_id: bigint | null }): { documentTypeCode: DocumentTypeCode; documentLineId: bigint } {
  return resolution.goods_issue_line_id === null
    ? { documentTypeCode: 'STOCK_TRANSFER', documentLineId: resolution.stock_transfer_line_id as bigint }
    : { documentTypeCode: 'GOODS_ISSUE', documentLineId: resolution.goods_issue_line_id };
}

/** 보낸 LOT 의 원래 위치 — 삭제·사용 중지면 보낸 창고의 적치 대기(사용자 결정 2026-12-20). */
async function backLocation(tx: Tx, warehouseId: bigint, locationId: bigint): Promise<bigint> {
  const original = await tx.location.findUnique({ where: { location_id: locationId }, select: { is_active: true, is_deleted: true } });
  if (original !== null && original.is_active && !original.is_deleted) return locationId;
  const staging = await tx.location.findFirst({ where: { warehouse_id: warehouseId, system_role_code: 'PUTAWAY_STAGING' }, select: { location_id: true } });
  if (staging === null) throw new Error(`적치 대기 위치가 없는 창고: ${warehouseId}`);
  return staging.location_id;
}
