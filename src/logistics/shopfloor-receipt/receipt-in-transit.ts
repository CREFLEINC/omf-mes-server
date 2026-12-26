import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, ErrorItem, field } from '../../common/errors';
import { InventoryPostingService } from '../../core/inventory-posting';
import { lockBalancesInOrder } from '../../core/inventory-posting/balance-lock';

const SOURCE_DOCUMENT_TYPE = 'SHOPFLOOR_RECEIPT';
const IN_TRANSIT = 'IN_TRANSIT';

export interface InTransitReceipt {
  shopfloorReceiptId: bigint;
  shopfloorReceiptNo: string;
  /** 수령 도착 위치. 없으면(W/O 직접 수령) 출고 도착 위치에 그대로 둔다. 줄이 바로 둘 위치를 가졌으면 그 줄은 그 위치다. */
  destinationLocationId: bigint | null;
  businessDate: string;
  occurredAt: Date;
}

/**
 * 이동 중으로 보낸 출고의 수령 — 받은 양을 출고가 세운 {생산 창고, 출고 도착 위치, IN_TRANSIT} 에서 빼서
 * 수령 도착 위치의 출고 전 재고 상태로 세운다(사용자 결정 2026-12-20). 덜 받은 양은 이동 중에 남는다.
 * 줄마다 옮긴 원장 줄을 수령 줄에 적는다.
 */
export async function postInTransitReceipt(
  tx: Prisma.TransactionClient,
  posting: InventoryPostingService,
  receipt: InTransitReceipt,
  appUserId: number | undefined,
): Promise<void> {
  // 본문 줄 순서로 만들었다 — id 순서가 본문 자리다(받은 0 줄도 자리를 센다).
  const all = await tx.shopfloor_receipt_line.findMany({
    where: { shopfloor_receipt_id: receipt.shopfloorReceiptId },
    orderBy: { shopfloor_receipt_line_id: 'asc' },
    select: {
      shopfloor_receipt_line_id: true, item_id: true, lot_id: true, uom_id: true, received_qty: true, putaway_location_id: true,
      goods_issue_line: { select: { inventory_transaction_line: true } },
    },
  });
  const lines = all.flatMap((row, bodyIndex) => {
    if (!row.received_qty.greaterThan(0)) return [];
    const origin = row.goods_issue_line.inventory_transaction_line;
    // 이동 중 출고는 줄마다 도착이 있는 원장 줄을 남겼다 — 없으면 출고가 어긋난 것이다.
    if (origin?.to_warehouse_id == null || origin.to_location_id == null) {
      throw new Error(`이동 중 출고 줄에 도착 원장이 없다: shopfloor_receipt_line ${row.shopfloor_receipt_line_id}`);
    }
    return [{ row, bodyIndex, origin: { ...origin, to_warehouse_id: origin.to_warehouse_id, to_location_id: origin.to_location_id } }];
  });
  if (lines.length === 0) return;

  const warehouse = await tx.warehouse.findUniqueOrThrow({
    where: { warehouse_id: lines[0].origin.to_warehouse_id },
    select: { business_unit_id: true, plant_id: true, plant: { select: { legal_entity_id: true } } },
  });
  const axis = { legalEntityId: warehouse.plant.legal_entity_id, businessUnitId: warehouse.business_unit_id, plantId: warehouse.plant_id };
  const dimOf = (r: { warehouseId: bigint; locationId: bigint; itemId: bigint; lotKey: bigint; quality: string | null; ownership: string; owner: bigint | null }) =>
    `${r.warehouseId}:${r.locationId}:${r.itemId}:${r.lotKey}:${r.quality}:${r.ownership}:${r.owner ?? ''}`;
  const fromDim = ({ row, origin }: (typeof lines)[number]) => dimOf({
    warehouseId: origin.to_warehouse_id, locationId: origin.to_location_id, itemId: row.item_id, lotKey: row.lot_id,
    quality: origin.to_quality_status_code, ownership: origin.ownership_type_code, owner: origin.owner_partner_id,
  });
  const toLocationId = ({ row, origin }: Pick<(typeof lines)[number], 'row' | 'origin'>) => row.putaway_location_id ?? receipt.destinationLocationId ?? origin.to_location_id;

  const locked = await lockBalancesInOrder(tx, lines.flatMap(({ row, origin }) => [origin.to_location_id, toLocationId({ row, origin })].map((locationId) => ({
    ...axis, warehouseId: origin.to_warehouse_id, locationId, itemId: row.item_id, lotKey: row.lot_id,
  }))));
  const moving = new Map(locked.filter((b) => b.inventory_status_code === IN_TRANSIT).map((b) => [dimOf({
    warehouseId: b.warehouseId, locationId: b.locationId, itemId: b.itemId, lotKey: b.lotKey,
    quality: b.quality_status_code, ownership: b.ownership_type_code, owner: b.owner_partner_id,
  }), b.available_qty ?? new Prisma.Decimal(0)]));
  // 같은 자리를 두 줄이 쓰면 «합계»로 본다 — 줄마다 보면 둘째 줄에서 트리거가 500 을 낸다.
  const need = new Map<string, Prisma.Decimal>();
  for (const line of lines) need.set(fromDim(line), (need.get(fromDim(line)) ?? new Prisma.Decimal(0)).plus(line.row.received_qty));
  const errors: ErrorItem[] = lines.flatMap((line) =>
    (moving.get(fromDim(line)) ?? new Prisma.Decimal(0)).lessThan(need.get(fromDim(line)) as Prisma.Decimal)
      ? [field(`lines[${line.bodyIndex}].receivedQty`, ERROR_CODE.NEGATIVE_BALANCE, '이동 중 수량보다 많이 받을 수 없습니다.')]
      : []);
  if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);

  const posted = await posting.post(tx, {
    businessDate: receipt.businessDate,
    occurredAt: receipt.occurredAt,
    transactionTypeCode: SOURCE_DOCUMENT_TYPE,
    transactionNo: receipt.shopfloorReceiptNo,
    statusCode: 'POSTED',
    plantId: Number(axis.plantId),
    sourceDocumentTypeCode: SOURCE_DOCUMENT_TYPE,
    sourceDocumentId: Number(receipt.shopfloorReceiptId),
    erpMove: true,
    idempotencyKey: `${SOURCE_DOCUMENT_TYPE}:${receipt.shopfloorReceiptNo}`,
    createdBy: appUserId,
    lines: lines.map(({ row, origin }) => ({
      itemId: Number(row.item_id), lotId: Number(row.lot_id), qty: Number(row.received_qty), uomId: Number(row.uom_id),
      from: {
        warehouseId: Number(origin.to_warehouse_id), locationId: Number(origin.to_location_id),
        qualityStatusCode: origin.to_quality_status_code as string, inventoryStatusCode: IN_TRANSIT,
      },
      to: {
        warehouseId: Number(origin.to_warehouse_id), locationId: Number(toLocationId({ row, origin })),
        // 품질은 그대로, 재고 상태는 출고 전으로 되돌린다(재고 이동 도착과 같다).
        qualityStatusCode: origin.to_quality_status_code as string, inventoryStatusCode: origin.from_inventory_status_code as string,
      },
      ownershipTypeCode: origin.ownership_type_code,
      ...(origin.owner_partner_id === null ? {} : { ownerPartnerId: Number(origin.owner_partner_id) }),
    })),
  });
  if (posted.alreadyPosted) throw new Error(`수령 원장이 이미 있다: ${receipt.shopfloorReceiptNo}`);

  const ledger = await tx.inventory_transaction_line.findMany({
    where: { inventory_transaction_id: posted.inventoryTransactionId, business_date: new Date(`${receipt.businessDate}T00:00:00.000Z`) },
    orderBy: { line_no: 'asc' },
    select: { inventory_transaction_line_id: true },
  });
  if (ledger.length !== lines.length) throw new Error(`수령 원장 줄 수가 다르다: ${ledger.length} ≠ ${lines.length}`);
  for (const [index, { row }] of lines.entries()) {
    await tx.shopfloor_receipt_line.update({
      where: { shopfloor_receipt_line_id: row.shopfloor_receipt_line_id },
      data: { inventory_transaction_line_id: ledger[index].inventory_transaction_line_id },
    });
  }
}
