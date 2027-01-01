import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { recordTerminalWorkerAudit } from '../../../audit/terminal-worker-audit';
import { ConflictException, ERROR_CODE, field, one } from '../../../common/errors';
import type { WriteTransaction } from '../../../common/master';
import { REGRIND_MAX_PCT, regrindLimit, regrindOf } from '../../../core/bom';
import { InventoryPostingService } from '../../../core/inventory-posting';
import { releasePickedLines } from '../../../core/material-issue/whole-lot-picks';
import { LogisticsWriteActor } from '../../logistics-write-actor';
import { assertMoments } from '../picking-pick.service';
import { PickingQueryService } from '../picking-query.service';
import { ShortagePlace, shortagePlaces } from '../shortage-places';
import { PickingOrderDetail } from '../picking-view';
import { lockLotInWarehouse, lockLots, lotBlockReason, pickableLots, pickedElsewhere } from './lot-balances';
import { notInWarehouseReason } from './not-in-warehouse-reason';
import { isWholeLotOrder, stateLocked } from './whole-lot-order';
import { forThisOrder, pickedOnOtherOrders } from './other-orders';

/** 계약 `PickingLotPick`. */
export interface PickingLotPick {
  lotNo: string;
  businessDate: string;
  occurredAt: string;
}

/** 계약 `PickingLotUnpick`. */
export interface PickingLotUnpick {
  lotId: number;
}

export interface LockedOrder {
  picking_order_id: bigint;
  picking_order_no: string;
  source_document_id: bigint;
  warehouse_id: bigint;
  status_code: string;
  version_no: number;
}

const REGISTERED = 'REGISTERED';
const TRANSACTION_OPTIONS = { timeout: 15_000, maxWait: 5_000 };
/** 피킹할 수 없는 사유 — 계약 `LOT_NOT_PICKABLE` 의 `detail`. */
const BLOCK_LABEL: Record<string, string> = {
  HELD: '보류', DEFECTIVE: '불량', PENDING: '대기', SCRAPPED: '폐기', NO_STOCK: '재고 없음', SHORTAGE_RECORDED: '실재고 부족',
};

/**
 * 통째 지시서의 LOT 통째 집기·집기 취소(피처 021 R-4·R-5 · FR-006~FR-010). 줄을 고르지 않는다 — 지시서에 그 품목이 있고 집을
 * 양이 남았는지만 보고(추천 목록에 있는지는 보지 않는다), 이 창고의 그 LOT 집을 수 있는 잔액 전부를 집는다.
 * 지시서 헤더 `FOR UPDATE` 로 같은 지시서의 집기·취소·완료와 직렬, 다른 지시서와는 잔액 잠금 + 「다른 지시서에서 집음」 검사.
 */
@Injectable()
export class PickLotService {
  constructor(
    private readonly posting: InventoryPostingService,
    private readonly queries: PickingQueryService,
  ) {}

  async pickLot(
    pickingOrderId: number, body: PickingLotPick, actor: LogisticsWriteActor,
    transact: WriteTransaction<PickingOrderDetail & { alreadyPicked: boolean }>,
  ): Promise<PickingOrderDetail & { alreadyPicked: boolean }> {
    assertMoments(body);
    return transact(async (tx) => {
      const order = await lockWholeLotOrder(tx, pickingOrderId);
      await assertOpen(tx, order);
      // LOT 번호는 공장 안에서 유일하다(uq_lot) — 지시서 창고의 공장.
      const { plant_id: plantId } = await tx.warehouse.findUniqueOrThrow({ where: { warehouse_id: order.warehouse_id }, select: { plant_id: true } });
      const lot = await tx.lot.findFirst({
        where: { lot_no: body.lotNo, plant_id: plantId },
        select: { lot_id: true, item_id: true, status_code: true },
      });
      if (lot === null) throw one(field('lotNo', ERROR_CODE.INVALID, '없는 LOT 입니다.'));
      const lines = await tx.picking_line.findMany({ where: { picking_order_id: order.picking_order_id } });
      const already = lines.some((line) => line.lot_id === lot.lot_id && line.picked_qty.gt(0));
      if (!already) await this.pickWhole(tx, order, lot, lines, actor);
      if (!already && actor.terminalAudit !== undefined) {
        await recordTerminalWorkerAudit(tx, { actor: actor.terminalAudit, targetTypeCode: 'PICKING_ORDER', targetId: order.picking_order_id, eventTypeCode: 'PICK_LOT' });
      }
      return { ...(await this.detail(tx, order)), alreadyPicked: already };
    }, TRANSACTION_OPTIONS);
  }

  async unpickLot(
    pickingOrderId: number, body: PickingLotUnpick, actor: LogisticsWriteActor, transact: WriteTransaction<PickingOrderDetail>,
  ): Promise<PickingOrderDetail> {
    return transact(async (tx) => {
      const order = await lockWholeLotOrder(tx, pickingOrderId);
      await assertOpen(tx, order);
      const lines = await tx.picking_line.findMany({ where: { picking_order_id: order.picking_order_id, lot_id: BigInt(body.lotId), picked_qty: { gt: 0 } } });
      if (lines.length === 0) throw conflict('LOT_NOT_PICKED', '이 지시서에서 집은 LOT 이 아닙니다.');
      await releasePickedLines(tx, lines.map((line) => ({ ...line, warehouse_id: order.warehouse_id })));
      // 추천 줄은 남기고(picked 0) 추천 밖 줄은 지운다 — 출고 줄이 가리키지 않는다(완료 전).
      await tx.picking_line.deleteMany({ where: { picking_line_id: { in: lines.filter((l) => !l.recommended).map((l) => l.picking_line_id) } } });
      await touch(tx, order, actor);
      if (actor.terminalAudit !== undefined) {
        await recordTerminalWorkerAudit(tx, { actor: actor.terminalAudit, targetTypeCode: 'PICKING_ORDER', targetId: order.picking_order_id, eventTypeCode: 'UNPICK_LOT' });
      }
      return this.detail(tx, order);
    }, TRANSACTION_OPTIONS);
  }

  /**
   * 상세 되읽기 — 「다 집음」 · 「집을 LOT 없음」 · 집기 전 출고 예정은 이 창고에서 지금 집을 수 있는 LOT 까지 본다(#469).
   * 품목은 **요청 줄**에서 잡는다 — 배정 때 추천 줄이 없던 자재도 나중에 들어온 LOT 이 있으면 집을 LOT 없음이 아니다.
   */
  detail(db: Prisma.TransactionClient, order: { picking_order_id: bigint }): Promise<PickingOrderDetail> {
    return this.queries.get(Number(order.picking_order_id), db, async (row) => {
      const requested = await db.material_issue_request_line.findMany({
        where: { material_issue_request_id: row.source_document_id }, select: { item_id: true },
      });
      return pickableLots(db, { warehouseId: row.warehouse_id, itemIds: [...new Set(requested.map((line) => line.item_id))], pickingOrderId: row.picking_order_id });
    });
  }

  /** 검사 ①~⑤(contracts §1 표 순서) 뒤 위치마다 (LOT, 위치) 줄을 맞추고 집는다. */
  async pickWhole(
    tx: Prisma.TransactionClient,
    order: LockedOrder,
    lot: { lot_id: bigint; item_id: bigint; status_code: string },
    lines: Prisma.picking_lineGetPayload<object>[],
    actor: LogisticsWriteActor,
  ): Promise<void> {
    // LOT → 잔액 순서(보류 쓰기와 같다). 상태는 잠근 뒤 읽은 값으로 본다 — 호출자가 읽은 값은 잠그기 전이다.
    const [locked] = await lockLots(tx, [lot.lot_id]);
    const ownLines = await requestLinesOf(tx, order, lot.item_id);
    const requestLines = forThisOrder(ownLines, await pickedOnOtherOrders(tx, order));
    if (requestLines.length === 0) throw conflict('ITEM_NOT_REQUIRED', '이 지시서에 필요한 자재가 아닙니다.');
    const ownIds = new Set(ownLines.map((line) => line.material_issue_request_line_id));
    const requested = requestLines.reduce((sum, line) => sum.plus(line.requested_qty), new Prisma.Decimal(0));
    // 그 품목의 피킹 + 그 요청 줄을 채운 재생재 피킹.
    const picked = lines
      .filter((line) => line.item_id === ownLines[0].item_id || (line.material_issue_request_line_id !== null && ownIds.has(line.material_issue_request_line_id)))
      .reduce((sum, line) => sum.plus(line.picked_qty), new Prisma.Decimal(0));
    if (requested.minus(picked).lte(0)) throw conflict('NO_REMAINING_NEED', '이 자재는 더 집을 양이 없습니다.');

    const { held, pickable } = await lockLotInWarehouse(tx, { itemId: lot.item_id, lotId: lot.lot_id, warehouseId: order.warehouse_id });
    if (held.length === 0) {
      const meta = await notInWarehouseReason(tx, order.warehouse_id, lot.lot_id);
      throw conflict('NOT_IN_WAREHOUSE', '이 생산 창고의 LOT 이 아닙니다.', meta);
    }
    const reason = await lotBlockReason(tx, locked ?? lot);
    if (reason !== null) throw notPickable(reason);
    const elsewhere = await pickedElsewhere(tx, lot.lot_id, order.picking_order_id);
    if (elsewhere !== null) {
      const { pickingOrderNo, issueRequestNo } = elsewhere;
      // 작업자가 화면에서 보는 번호는 출고 요청 번호 하나다(사용자 결정 2027-01-01).
      throw conflict('LOT_PICKED_ELSEWHERE', `다른 지시서에서 집은 LOT 입니다(${issueRequestNo ?? pickingOrderNo}).`, {
        pickingOrderNo, ...(issueRequestNo === null ? {} : { issueRequestNo }),
      });
    }
    if (pickable.length === 0) throw noStock(await shortagePlaces(tx, order.warehouse_id, lot.lot_id));
    if (ownLines[0].item_id !== lot.item_id) {
      await assertRegrindRoom(tx, order, ownLines, lot.item_id, pickable.reduce((sum, row) => sum.plus(row.available_qty as Prisma.Decimal), new Prisma.Decimal(0)));
    }
    // 한 위치에 집을 수 있는 행이 둘이면(정상·검사 대기 — LOT 판정이 바뀌어도 행 품질은 그대로다 · #302) 모두 집는다.
    // 줄은 (LOT, 위치)마다 하나(합계)이고, 출고 완료가 행마다 원래 품질로 따로 낸다(postIssue splitPickedRows).
    const byLocation = new Map<bigint, typeof pickable>();
    for (const row of pickable) byLocation.set(row.locationId, [...(byLocation.get(row.locationId) ?? []), row]);

    // 요청 줄 — 집을 양이 남은 첫 줄(없으면 마지막 줄). W/O 귀속이 이 줄을 탄다(F-15).
    const pickedOf = (id: bigint) => lines.filter((l) => l.material_issue_request_line_id === id).reduce((s, l) => s.plus(l.picked_qty), new Prisma.Decimal(0));
    const target = requestLines.find((line) => line.requested_qty.gt(pickedOf(line.material_issue_request_line_id))) ?? requestLines[requestLines.length - 1];
    let lineNo = lines.reduce((max, line) => Math.max(max, line.line_no), 0);
    const userId = actor.appUserId == null ? null : BigInt(actor.appUserId);
    for (const [locationId, rows] of byLocation) {
      const qty = rows.reduce((sum, row) => sum.plus(row.available_qty as Prisma.Decimal), new Prisma.Decimal(0));
      const own = lines.find((line) => line.lot_id === lot.lot_id && line.location_id === locationId);
      if (own === undefined) {
        await tx.picking_line.create({
          data: {
            picking_order_id: order.picking_order_id, line_no: ++lineNo, item_id: lot.item_id, lot_id: lot.lot_id, location_id: locationId,
            planned_qty: qty, picked_qty: qty, uom_id: target.uom_id, status_code: REGISTERED, recommended: false,
            material_issue_request_line_id: target.material_issue_request_line_id, created_by: userId, updated_by: userId,
          },
        });
      } else {
        // 통째 집기는 계획을 집는 순간의 가용으로 고쳐 쓴다 — ck_picking_qty(picked ≤ planned) 그대로(R-2).
        await tx.picking_line.update({
          where: { picking_line_id: own.picking_line_id },
          data: { planned_qty: qty, picked_qty: qty, version_no: { increment: 1 }, updated_by: userId, updated_at: new Date() },
        });
      }
      await this.posting.pick(tx, rows.map((row) => ({
        dimension: {
          legalEntityId: row.legalEntityId, businessUnitId: row.businessUnitId, plantId: row.plantId, warehouseId: row.warehouseId,
          locationId: row.locationId, itemId: row.itemId, lotId: row.lotId, qualityStatusCode: row.quality_status_code,
          inventoryStatusCode: row.inventory_status_code, ownershipTypeCode: row.ownership_type_code, ownerPartnerId: row.owner_partner_id,
        },
        delta: new Prisma.Decimal(row.available_qty as Prisma.Decimal),
        inventoryReservationId: null,
        field: 'lotNo',
      })));
    }
    await touch(tx, order, actor);
  }
}

type RequestLine = Prisma.material_issue_request_lineGetPayload<object>;

/** LOT 품목의 요청 줄 — 없으면 그 품목을 재생재로 둔 신재의 요청 줄(재생재는 신재 줄을 대신한다 · 사용자 결정 2026-12-16). */
async function requestLinesOf(tx: Prisma.TransactionClient, order: LockedOrder, itemId: bigint): Promise<RequestLine[]> {
  const all = await tx.material_issue_request_line.findMany({ where: { material_issue_request_id: order.source_document_id }, orderBy: { line_no: 'asc' } });
  const own = all.filter((line) => line.item_id === itemId);
  if (own.length > 0) return own;
  const virgin = (await regrindOf(tx, all.map((line) => line.item_id))).get(itemId);
  return virgin === undefined ? [] : all.filter((line) => line.item_id === virgin);
}

/**
 * 재생재 상한 — 그 요청의 모든 지시서(취소 아님)에서 이 신재 줄로 집은 재생재 + 이 LOT 이 신재 요청의 % 를 넘으면 409.
 * LOT 은 통째로 집으므로 넘는 LOT 은 집지 않는다(사용자 결정 2026-12-16 「넘으면 막기」).
 */
async function assertRegrindRoom(
  tx: Prisma.TransactionClient,
  order: LockedOrder,
  virginLines: readonly RequestLine[],
  regrindItemId: bigint,
  lotQty: Prisma.Decimal,
): Promise<void> {
  const limit = regrindLimit(virginLines.reduce((sum, line) => sum.plus(line.requested_qty), new Prisma.Decimal(0)));
  const { _sum } = await tx.picking_line.aggregate({
    where: {
      item_id: regrindItemId,
      material_issue_request_line_id: { in: virginLines.map((line) => line.material_issue_request_line_id) },
      picking_order: { source_document_type_code: 'MATERIAL_ISSUE_REQUEST', source_document_id: order.source_document_id, status_code: { not: 'CANCELLED' } },
    },
    _sum: { picked_qty: true },
  });
  const picked = _sum.picked_qty ?? new Prisma.Decimal(0);
  if (picked.plus(lotQty).lte(limit)) return;
  throw conflict(
    'REGRIND_OVER_LIMIT',
    `재생재는 필요량의 ${REGRIND_MAX_PCT}%(${limit.toNumber()})까지만 집을 수 있습니다 — 집은 재생재 ${picked.toNumber()}, 이 LOT ${lotQty.toNumber()}.`,
    { limitQty: limit.toNumber(), pickedQty: picked.toNumber(), lotQty: lotQty.toNumber() },
  );
}

/** 지시서 헤더를 잠그고 통째·열림을 본다 — 404 · 409 STATE_LOCKED. 완료(:complete)도 이것으로 시작한다. */
export async function lockWholeLotOrder(tx: Prisma.TransactionClient, pickingOrderId: number, lock = true): Promise<LockedOrder> {
  const [order] = await tx.$queryRaw<LockedOrder[]>`
    SELECT picking_order_id, picking_order_no, source_document_id, warehouse_id, status_code, version_no
      FROM logistics.picking_order WHERE picking_order_id = ${pickingOrderId} ${lock ? Prisma.sql`FOR UPDATE` : Prisma.empty}`;
  if (order === undefined) throw new NotFoundException('없는 피킹 지시입니다.');
  if (!(await isWholeLotOrder(tx, order.picking_order_id))) throw stateLocked('생산 창고 W/O 출고 지시서가 아닙니다.');
  return order;
}

/** 열린 지시서인가 — 완료·취소, 또는 요청이 닫혔으면(W/O 취소·마감) 409 STATE_LOCKED(FR-018). */
export async function assertOpen(tx: Prisma.TransactionClient, order: LockedOrder): Promise<void> {
  const request = await tx.material_issue_request.findUnique({ where: { material_issue_request_id: order.source_document_id }, select: { closed_at: true, status_code: true } });
  if (order.status_code !== REGISTERED || request === null || request.closed_at !== null || request.status_code !== REGISTERED) {
    throw stateLocked('완료되거나 취소된 지시서입니다.');
  }
}

async function touch(tx: Prisma.TransactionClient, order: LockedOrder, actor: LogisticsWriteActor): Promise<void> {
  await tx.picking_order.update({
    where: { picking_order_id: order.picking_order_id },
    data: { version_no: { increment: 1 }, updated_at: new Date(), updated_by: actor.appUserId == null ? null : BigInt(actor.appUserId) },
  });
}

/** 409 — 계약 `PickingConflictResponse`(code · meta · 완료의 blockers·preview). */
export function conflict(
  code: string,
  message: string,
  meta?: Record<string, string | number | object[]>,
  extra: { blockers?: object[]; preview?: object } = {},
): ConflictException {
  return new ConflictException('user', message, { code, ...(meta === undefined ? {} : { meta }), ...(extra as object) });
}

export function notPickable(reason: string, meta: Record<string, object[]> = {}): ConflictException {
  return conflict('LOT_NOT_PICKABLE', `피킹할 수 없는 LOT 입니다(${BLOCK_LABEL[reason] ?? reason}).`, { reasonCode: reason, ...meta });
}

/** 집을 재고가 없을 때의 409 — 부족으로 적어 둔 LOT 이면 그 위치를 알려 PDA 가 「찾았어요」로 풀게 한다. */
export function noStock(places: readonly ShortagePlace[]): ConflictException {
  return places.length === 0 ? notPickable('NO_STOCK') : notPickable('SHORTAGE_RECORDED', { locations: [...places] });
}
