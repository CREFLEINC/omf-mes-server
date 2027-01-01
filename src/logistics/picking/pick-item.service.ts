import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { recordTerminalWorkerAudit } from '../../audit/terminal-worker-audit';
import { ERROR_CODE, field, one } from '../../common/errors';
import type { WriteTransaction } from '../../common/master';
import { InventoryPostingService } from '../../core/inventory-posting';
import { LockedBalanceRow } from '../../core/inventory-posting/balance-lock';
import { lockMaterialPick } from '../../core/material-issue/picking-lock';
import { LogisticsWriteActor } from '../logistics-write-actor';
import { gatherCarts } from './cart-gather';
import { pickShortage } from './pick-shortage';
import { ChangedCart, RenumberedCarts, changedCarts } from './picking-cart';
import { PickingPickService, assertMoments } from './picking-pick.service';
import { PickingQueryService } from './picking-query.service';
import { PickingOrderDetail } from './picking-view';
import { shortagePlaces } from './shortage-places';
import { lockLotInWarehouse, lockLots, lotBlockReason } from './whole-lot/lot-balances';
import { notInWarehouseReason } from './whole-lot/not-in-warehouse-reason';
import { conflict, noStock, notPickable } from './whole-lot/pick-lot.service';
import { stateLocked } from './whole-lot/whole-lot-order';

/** 계약 `PickingItemPick`. */
export interface PickingItemPick {
  lotNo: string;
  /** 이번에 더 집는 양. 비우면 min(남은 수량, 그 위치의 LOT 가용). */
  qty?: number;
  locationId?: number;
  businessDate: string;
  occurredAt: string;
}

/** 집은 뒤의 지시서 상세와, 이어 싣느라 번호가 바뀐 대차. */
export type PickedItem = PickingOrderDetail & { changedCarts: ChangedCart[] };

const REGISTERED = 'REGISTERED';
const TRANSACTION_OPTIONS = { timeout: 15_000, maxWait: 5_000 };
const ZERO = new Prisma.Decimal(0);

type OrderRow = Prisma.picking_orderGetPayload<{ include: { warehouse: { select: { plant_id: true } } } }>;
type RequestLine = Prisma.material_issue_request_lineGetPayload<object>;

/**
 * 품목 단위 지시서의 LOT 집기(사용자 결정 2026-12-26). 지시서에는 품목과 남은 수량만 있고 피킹 줄은 찍을 때 (LOT, 위치)마다 생긴다 —
 * 재고 없이 낸 지시서도 자재가 들어오면 그대로 집는다. 통째 집기(`:pick-lot`)와 달리 수량을 나눠 집고, 요청보다 더 집지 않는다.
 * 재고가 모자랄 때의 순서(긴급 → 도착 기한)는 화면 안내일 뿐이라 여기서 막지 않는다.
 */
@Injectable()
export class PickItemService {
  constructor(
    private readonly posting: InventoryPostingService,
    private readonly picks: PickingPickService,
    private readonly queries: PickingQueryService,
  ) {}

  async pickItem(
    pickingOrderId: number, body: PickingItemPick, actor: LogisticsWriteActor, transact: WriteTransaction<PickedItem>,
  ): Promise<PickedItem> {
    assertMoments(body);
    return transact(async (tx) => {
      // 남은 수량은 지시서의 줄 전부에서 센다 — 같은 지시서의 집기끼리 줄을 세운다. 머리는 잠그지 않는다: 출고 확정이 줄 → 머리 순서로 잠근다.
      await lockMaterialPick(tx, pickingOrderId);
      const order = await openOrder(tx, pickingOrderId);
      const lot = await tx.lot.findFirst({ where: { lot_no: body.lotNo, plant_id: order.warehouse.plant_id }, select: { lot_id: true, item_id: true, uom_id: true } });
      if (lot === null) throw one(field('lotNo', ERROR_CODE.INVALID, '없는 LOT 입니다.'));
      const { line: target, remaining } = await neededLine(tx, order, lot.item_id);
      if (lot.uom_id !== target.uom_id) throw one(field('lotNo', ERROR_CODE.INVALID, '피킹 단위가 다른 LOT입니다.'));

      const { locationId, available } = await pickPlace(tx, order.warehouse_id, lot, body.locationId);
      const qty = body.qty === undefined ? Prisma.Decimal.min(remaining, available) : new Prisma.Decimal(body.qty);
      if (qty.gt(remaining)) throw one(field('qty', ERROR_CODE.RANGE, `남은 수량(${remaining.toString()})보다 많이 집을 수 없습니다.`));
      const userId = actor.appUserId == null ? null : BigInt(actor.appUserId);
      const line = await lineFor(tx, order, target, { lotId: lot.lot_id, locationId, qty, userId });
      const place = { pickingLineId: line.picking_line_id, warehouseId: order.warehouse_id, locationId, lotId: lot.lot_id, uomId: target.uom_id };
      if (qty.gt(available)) throw await pickShortage(tx, { ...place, delta: qty }, 'qty');
      const renumbered: RenumberedCarts = new Map();
      await this.picks.move(tx, { ...line, picking_order_no: order.picking_order_no, warehouse_id: order.warehouse_id }, qty, body, actor.appUserId, renumbered);
      await tx.picking_line.update({
        where: { picking_line_id: line.picking_line_id },
        data: { picked_qty: { increment: qty }, version_no: { increment: 1 }, updated_by: userId, updated_at: new Date() },
      });
      await gatherCarts(tx, this.posting, this.picks, {
        owner: { pickingOrderId: order.picking_order_id, requestLineId: target.material_issue_request_line_id },
        warehouseId: order.warehouse_id, pickingOrderNo: order.picking_order_no, moments: body, appUserId: actor.appUserId ?? undefined, renumbered,
      });
      if (actor.terminalAudit !== undefined) {
        await recordTerminalWorkerAudit(tx, { actor: actor.terminalAudit, targetTypeCode: 'PICKING_LINE', targetId: line.picking_line_id, eventTypeCode: 'PICK' });
      }
      return { ...(await this.queries.get(pickingOrderId, tx)), changedCarts: await changedCarts(tx, renumbered) };
    }, TRANSACTION_OPTIONS);
  }
}

/** 품목 단위이고 열린 지시서 — 요청이 닫혔으면(W/O 마감) 집은 것의 출고만 남고 더 집지 않는다. */
async function openOrder(tx: Prisma.TransactionClient, pickingOrderId: number): Promise<OrderRow> {
  const order = await tx.picking_order.findUnique({ where: { picking_order_id: pickingOrderId }, include: { warehouse: { select: { plant_id: true } } } });
  if (order === null) throw new NotFoundException('없는 피킹 지시입니다.');
  if (!order.item_level) throw stateLocked('LOT 스캔으로 집는 품목 단위 피킹 지시가 아닙니다.');
  const request = await tx.material_issue_request.findUnique({ where: { material_issue_request_id: order.source_document_id }, select: { closed_at: true, status_code: true } });
  if (order.status_code !== REGISTERED || request?.status_code !== REGISTERED || request.closed_at !== null) {
    throw stateLocked('완료되거나 취소된 피킹 지시는 변경할 수 없습니다.');
  }
  return order;
}

/** 이 품목의 집을 양이 남은 첫 요청 줄과 남은 양 — 요청 − 취소 안 된 지시서에서 집은 양. */
async function neededLine(tx: Prisma.TransactionClient, order: OrderRow, itemId: bigint): Promise<{ line: RequestLine; remaining: Prisma.Decimal }> {
  const lines = await tx.material_issue_request_line.findMany({
    where: { material_issue_request_id: order.source_document_id, item_id: itemId },
    include: { picking_line: { where: { picking_order: { status_code: { not: 'CANCELLED' } } }, select: { picked_qty: true } } },
    orderBy: { line_no: 'asc' },
  });
  if (lines.length === 0) throw conflict('ITEM_NOT_REQUIRED', '이 피킹 지시에 필요한 자재가 아닙니다.');
  for (const line of lines) {
    const remaining = line.requested_qty.minus(line.picking_line.reduce((sum, pick) => sum.plus(pick.picked_qty), ZERO));
    if (remaining.gt(0)) return { line, remaining };
  }
  throw conflict('NO_REMAINING_NEED', '이 자재는 더 집을 양이 없습니다.');
}

/** 집을 위치와 그 위치의 가용. LOT → 잔액 순으로 잠근다(보류 쓰기와 같다). */
async function pickPlace(
  tx: Prisma.TransactionClient, warehouseId: bigint, lot: { lot_id: bigint; item_id: bigint }, wanted: number | undefined,
): Promise<{ locationId: bigint; available: Prisma.Decimal }> {
  const [locked] = await lockLots(tx, [lot.lot_id]);
  const { held, pickable } = await lockLotInWarehouse(tx, { itemId: lot.item_id, lotId: lot.lot_id, warehouseId });
  if (held.length === 0) throw conflict('NOT_IN_WAREHOUSE', '이 창고의 LOT 이 아닙니다.', await notInWarehouseReason(tx, warehouseId, lot.lot_id));
  const reason = await lotBlockReason(tx, locked);
  if (reason !== null) throw notPickable(reason);
  const places = new Map<bigint, Prisma.Decimal>();
  for (const row of pickable) places.set(row.locationId, (places.get(row.locationId) ?? ZERO).plus(row.available_qty as LockedBalanceRow['on_hand_qty']));
  // 부족으로 적힌 자리 — 집을 재고가 함께 있는 자리는 그냥 집으면 되므로 뺀다.
  const shortages = (await shortagePlaces(tx, warehouseId, lot.lot_id)).filter((place) => !places.has(BigInt(place.locationId)));
  if (places.size === 0) throw noStock(shortages);
  if (wanted !== undefined) {
    const available = places.get(BigInt(wanted));
    const recorded = shortages.filter((place) => place.locationId === wanted);
    if (available === undefined && recorded.length > 0) throw noStock(recorded);
    if (available === undefined) throw one(field('locationId', ERROR_CODE.INVALID, '이 위치에는 집을 수 있는 이 LOT 의 재고가 없습니다.'));
    return { locationId: BigInt(wanted), available };
  }
  const [[locationId, available]] = places;
  // 부족으로 적힌 자리에서 찾은 LOT 일 수 있다 — 한 곳만 남았어도 묻는다. 그냥 집으면 다른 선반의 재고가 빠진다.
  if (places.size === 1 && shortages.length === 0) return { locationId, available };
  const codes = await tx.location.findMany({ where: { location_id: { in: [...places.keys()] } }, select: { location_id: true, location_code: true, alias_name: true }, orderBy: { location_code: 'asc' } });
  throw conflict('LOT_LOCATION_REQUIRED', '이 LOT 은 여러 위치에 있습니다. 집는 위치를 고르세요.', {
    locations: codes.map((row) => ({ locationId: Number(row.location_id), locationCode: row.location_code, locationAlias: row.alias_name, qty: (places.get(row.location_id) as Prisma.Decimal).toNumber() })),
    ...(shortages.length === 0 ? {} : { shortageLocations: shortages }),
  });
}

/** 이 지시서의 (요청 줄, LOT, 위치) 줄 — 없으면 만든다. 계획은 집은 양을 따라간다(ck_picking_qty 가 집은 양 ≤ 계획을 지킨다). */
async function lineFor(
  tx: Prisma.TransactionClient, order: OrderRow, target: RequestLine, pick: { lotId: bigint; locationId: bigint; qty: Prisma.Decimal; userId: bigint | null },
) {
  const own = await tx.picking_line.findFirst({
    where: {
      picking_order_id: order.picking_order_id, material_issue_request_line_id: target.material_issue_request_line_id, lot_id: pick.lotId, location_id: pick.locationId,
    },
  });
  if (own !== null) {
    return tx.picking_line.update({ where: { picking_line_id: own.picking_line_id }, data: { planned_qty: own.picked_qty.plus(pick.qty) } });
  }
  const last = await tx.picking_line.aggregate({ where: { picking_order_id: order.picking_order_id }, _max: { line_no: true } });
  return tx.picking_line.create({
    data: {
      picking_order_id: order.picking_order_id, line_no: (last._max.line_no ?? 0) + 1, item_id: target.item_id, lot_id: pick.lotId, location_id: pick.locationId,
      planned_qty: pick.qty, picked_qty: 0, uom_id: target.uom_id, status_code: REGISTERED, recommended: false,
      material_issue_request_line_id: target.material_issue_request_line_id, created_by: pick.userId, updated_by: pick.userId,
    },
  });
}
