import { Prisma } from '@prisma/client';

import { ConflictException, ERROR_CODE, field, one } from '../../../common/errors';
import { inProcessQty, lockInProcessRows } from '../../../core/inventory-posting';
import type { PostingLine } from '../../../core/inventory-posting';
import { PRODUCTION_LOT_TYPE, WORK_ORDER_LOT_SOURCE } from '../../../core/lot';
import { inProcessInputLines } from '../in-process-inputs';
import { ADJUSTMENT_KIND, ADJUSTMENT_MESSAGES } from './close-adjustment-rules';

type Db = Prisma.TransactionClient;
const ZERO = new Prisma.Decimal(0);

export interface LotReturnPlan {
  /** 재공으로 되돌리는 원장 줄. */
  lines: PostingLine[];
  plantId: bigint;
  timezone: string;
}

interface ReturnLot { lot_id: bigint; item_id: bigint; uom_id: bigint; lot_type_code: string; status_code: string; source_type_code: string; source_id: bigint }

/**
 * 남은 생산 LOT 되돌림 판정(사용자 결정 2026-12-09) — 이 W/O 가 재공에서 바로 투입받은 생산 LOT 만, 투입받은 양에서 이미 되돌린
 * 양을 뺀 만큼까지. 되돌린 양은 실제 소모에서 빠지고 재고는 그 LOT 을 만든 W/O 의 재공 위치로 돌아간다.
 */
export async function judgeLotReturn(db: Db, workOrderId: bigint, lot: ReturnLot, qty: Prisma.Decimal): Promise<LotReturnPlan> {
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
  return {
    lines: [{
      itemId: Number(lot.item_id), lotId: Number(lot.lot_id), qty: qty.toNumber(), uomId: Number(lot.uom_id), ownershipTypeCode: 'OWNED',
      to: { warehouseId: Number(place.warehouse_id), locationId: Number(place.location_id), qualityStatusCode: lot.status_code, inventoryStatusCode: 'AVAILABLE' },
    }],
    plantId: plant.plant_id, timezone: plant.timezone_code,
  };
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
