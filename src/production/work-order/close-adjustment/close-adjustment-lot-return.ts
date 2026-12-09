import { Prisma } from '@prisma/client';

import { ConflictException, ERROR_CODE, field, one } from '../../../common/errors';
import { InventoryPostingService, inProcessQty, lockInProcessRows } from '../../../core/inventory-posting';
import type { PostingLine } from '../../../core/inventory-posting';
import { PRODUCTION_LOT_TYPE, WORK_ORDER_LOT_SOURCE } from '../../../core/lot';
import { postReceipt } from '../../../logistics/goods-receipt/receipt-posting';
import { inProcessInputLines } from '../in-process-inputs';
import { ADJUSTMENT_KIND, ADJUSTMENT_MESSAGES } from './close-adjustment-rules';
import { CLOSE_ADJUSTMENT_DOCUMENT } from './close-adjustment.constants';

type Db = Prisma.TransactionClient;
const ZERO = new Prisma.Decimal(0);

/** 되돌린 재고의 도착지 — 그 LOT 을 만든 W/O 의 생산품 입고 위치(기본) 또는 재공. */
export type LotReturnDestination = 'WAREHOUSE' | 'IN_PROCESS';

export interface LotReturnPlan {
  /** 재공으로 되돌리는 원장 줄 — 도착지가 창고여도 먼저 재공에 서고, 제품 입고가 거기서 꺼내 옮긴다. */
  lines: PostingLine[];
  /** 창고로 넣을 생산품 입고 위치 — 도착지가 재공이면 null. */
  fg: { warehouseId: bigint; locationId: bigint } | null;
  qualityStatusCode: string;
  plantId: bigint;
  timezone: string;
}

interface ReturnLot { lot_id: bigint; item_id: bigint; uom_id: bigint; lot_type_code: string; status_code: string; source_type_code: string; source_id: bigint }

/**
 * 남은 생산 LOT 되돌림 판정(사용자 결정 2026-12-09) — 이 W/O 가 재공에서 바로 투입받은 생산 LOT 만, 투입받은 양에서 이미 되돌린
 * 양을 뺀 만큼까지. 되돌린 양은 실제 소모에서 빠지고 재고는 그 LOT 을 만든 W/O 의 재공 위치로 돌아간다. 도착지가 창고면 그 W/O 의
 * 생산품 입고 위치로 제품 입고까지 한다 — 창고에 들어가는 길은 늘 입고 전표다.
 */
export async function judgeLotReturn(db: Db, workOrderId: bigint, lot: ReturnLot, qty: Prisma.Decimal, destination: LotReturnDestination): Promise<LotReturnPlan> {
  if (lot.lot_type_code !== PRODUCTION_LOT_TYPE) throw one(field('lotId', ERROR_CODE.INVALID, ADJUSTMENT_MESSAGES.NOT_PRODUCTION_LOT));
  const [inputs, returned, source] = await Promise.all([
    inProcessInputLines(db, workOrderId),
    db.work_order_close_adjustment.aggregate({
      where: { work_order_id: workOrderId, lot_id: lot.lot_id, kind_code: ADJUSTMENT_KIND.PRODUCTION_LOT_RETURN, cancelled_at: null }, _sum: { qty: true },
    }),
    lot.source_type_code !== WORK_ORDER_LOT_SOURCE ? null : db.work_order.findUnique({
      where: { work_order_id: lot.source_id },
      select: {
        in_process_location: {
          select: { location_id: true, warehouse_id: true, warehouse: { select: { plant: { select: { plant_id: true, timezone_code: true } } } } },
        },
        location_work_order_default_fg_location_idTolocation: { select: { location_id: true, warehouse_id: true } },
      },
    }),
  ]);
  const input = inputs.filter((row) => row.lotId === lot.lot_id).reduce((sum, row) => sum.plus(row.qty), ZERO);
  const place = source?.in_process_location ?? null;
  const plant = place?.warehouse.plant ?? null;
  if (input.isZero() || place === null || plant === null) throw one(field('lotId', ERROR_CODE.INVALID, ADJUSTMENT_MESSAGES.NOT_IN_PROCESS_INPUT));
  const available = input.minus(returned._sum.qty ?? ZERO);
  if (qty.greaterThan(available)) {
    throw new ConflictException('user', ADJUSTMENT_MESSAGES.returnExceeded(available.toString()), { code: 'QTY_EXCEEDED', meta: { availableQty: available.toNumber() } });
  }
  const fg = destination === 'IN_PROCESS' ? null : source?.location_work_order_default_fg_location_idTolocation ?? null;
  if (destination !== 'IN_PROCESS' && fg === null) throw one(field('destination', ERROR_CODE.INVALID, ADJUSTMENT_MESSAGES.NO_FG_LOCATION));
  return {
    lines: [{
      itemId: Number(lot.item_id), lotId: Number(lot.lot_id), qty: qty.toNumber(), uomId: Number(lot.uom_id), ownershipTypeCode: 'OWNED',
      to: { warehouseId: Number(place.warehouse_id), locationId: Number(place.location_id), qualityStatusCode: lot.status_code, inventoryStatusCode: 'AVAILABLE' },
    }],
    fg: fg === null ? null : { warehouseId: fg.warehouse_id, locationId: fg.location_id },
    qualityStatusCode: lot.status_code, plantId: plant.plant_id, timezone: plant.timezone_code,
  };
}

/** 되돌린 재고를 재공에서 꺼내 생산품 입고 위치로 넣는다 — 제품 입고 전표(원천 = 이 조정 기록 · 적치 지시 없음). */
export async function receiveReturnedLot(
  tx: Db, posting: InventoryPostingService,
  input: { adjustmentId: bigint; plan: LotReturnPlan; fg: NonNullable<LotReturnPlan['fg']>; businessDate: string; receiptNo: string; appUserId: number | undefined },
): Promise<void> {
  const [line] = input.plan.lines;
  await postReceipt(tx, posting, {
    receiptTypeCode: 'PRODUCT', plantId: Number(input.plan.plantId), warehouseId: Number(input.fg.warehouseId), receiptDatetime: new Date().toISOString(),
    sourceDocumentTypeCode: CLOSE_ADJUSTMENT_DOCUMENT, sourceDocumentId: Number(input.adjustmentId), businessDate: input.businessDate,
    lines: [{
      itemId: line.itemId, lotId: line.lotId as number, receiptQty: line.qty, uomId: line.uomId,
      qualityStatusCode: input.plan.qualityStatusCode, inventoryStatusCode: 'AVAILABLE', destinationLocationId: Number(input.fg.locationId),
    }],
  }, input.appUserId, input.receiptNo, null);
}

/**
 * 되돌림 취소 전 판정 — 취소는 되돌린 양을 재공에서 다시 뺀다. 창고에 넣었거나 다른 W/O 가 투입해 재공에 없으면 뺄 것이 없다(409).
 * 재공 잔액 행을 잠근 채 본다 — 같은 LOT 의 투입·제품 입고와 줄을 선다.
 */
export async function assertReturnStillInProcess(tx: Db, lotId: bigint, qty: Prisma.Decimal): Promise<void> {
  const left = inProcessQty((await lockInProcessRows(tx, [lotId])).get(lotId));
  if (left.lessThan(qty)) {
    throw new ConflictException('user', ADJUSTMENT_MESSAGES.returnNotInProcess(left.toString()), { code: ERROR_CODE.STATE_LOCKED });
  }
}
