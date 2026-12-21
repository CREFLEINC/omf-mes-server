import { NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { InventoryPostingService } from '../../core/inventory-posting';
// ⛔ 코어 파일은 import 만 한다(R-4) — 전용 「피킹 빼기」 함수 없이 Δ<0 피킹과 예약 해제를 잇는다.
import { lockBalancesByItemLot, withoutInTransit } from '../../core/inventory-posting/balance-lock';
import { releaseReservation } from '../../core/inventory-posting/reservation-qty';
import { SHIPMENT_REQUEST_LINE } from './shipment-progress';

const ZERO = new Prisma.Decimal(0);

/** 예약을 풀 피킹 LOT — 라인·품목·LOT. */
export interface ReleasableLot {
  shipment_request_line_id: bigint;
  item_id: bigint;
  lot_id: bigint;
}

/**
 * 그 라인·LOT 의 예약 행마다 남은 몫(reserved − released)을 되돌린다 — 잔액 `picked −q`(가용으로), 예약 `consumed −q · released +q`.
 * 잔액 행은 코어 순서로 잠그고 예약의 창고·위치로 고른다(예약은 차원 4칸만 담는다). [교체]·피킹 빼기가 같이 쓴다.
 */
export async function releaseLotPicks(tx: Prisma.TransactionClient, posting: InventoryPostingService, lot: ReleasableLot): Promise<void> {
  const reservations = await tx.inventory_reservation.findMany({
    where: { source_document_type_code: SHIPMENT_REQUEST_LINE, source_document_id: lot.shipment_request_line_id, lot_id: lot.lot_id },
    orderBy: { inventory_reservation_id: 'asc' },
  });
  // 피킹분은 가용 행에만 있다 — 도착이 같은 위치에 남긴 이동 중 행을 고르면 피킹 −q 가 0 아래로 내려간다.
  const balances = withoutInTransit(await lockBalancesByItemLot(tx, lot.item_id, lot.lot_id));
  for (const reservation of reservations) {
    const qty = new Prisma.Decimal(reservation.reserved_qty).minus(reservation.released_qty);
    if (!qty.greaterThan(ZERO)) continue;
    const balance = balances.find((row) => row.warehouseId === reservation.warehouse_id && row.locationId === reservation.location_id);
    if (balance === undefined) throw new Error(`풀 피킹분의 잔액 행이 없다: 예약 ${String(reservation.inventory_reservation_id)}`);
    const dimension = {
      legalEntityId: balance.legalEntityId, businessUnitId: balance.businessUnitId, plantId: balance.plantId,
      warehouseId: balance.warehouseId, locationId: balance.locationId, itemId: balance.itemId, lotId: balance.lotId,
      qualityStatusCode: balance.quality_status_code, inventoryStatusCode: balance.inventory_status_code,
      ownershipTypeCode: balance.ownership_type_code, ownerPartnerId: balance.owner_partner_id,
    };
    await posting.pick(tx, [{ dimension, delta: qty.negated(), inventoryReservationId: null, field: 'shipmentRequestLotId' }]);
    await releaseReservation(tx, reservation.inventory_reservation_id, lot.item_id, qty, 'shipmentRequestLotId');
  }
}

export interface LockedLot {
  shipment_request_lot_id: bigint;
  shipment_request_line_id: bigint;
  shipment_request_id: bigint;
  lot_id: bigint;
  item_id: bigint;
  uom_id: bigint;
  picked_qty: Prisma.Decimal;
  status_code: string;
}

/** 피킹 LOT 행·라인을 잠근다 — 같은 행의 교체·빼기·코드 저장·출하 완료가 서로를 기다린다. */
export async function lockLot(tx: Prisma.TransactionClient, shipmentRequestLotId: number): Promise<LockedLot> {
  const [lot] = await tx.$queryRaw<LockedLot[]>`
    SELECT srl.shipment_request_lot_id, srl.shipment_request_line_id, l.shipment_request_id, srl.lot_id,
           l.item_id, l.uom_id, srl.picked_qty, srl.status_code
      FROM logistics.shipment_request_lot srl
      JOIN logistics.shipment_request_line l ON l.shipment_request_line_id = srl.shipment_request_line_id
     WHERE srl.shipment_request_lot_id = ${shipmentRequestLotId}
       FOR UPDATE OF srl, l`;
  if (lot === undefined) throw new NotFoundException('없는 피킹 LOT 입니다.');
  return lot;
}
