import { Prisma } from '@prisma/client';

import { PrismaService } from '../../prisma/prisma.service';
import { locationPaths } from './location-verdict';

/** 계약 `MaterialLotPutAway`. */
export interface MaterialLotPutAwayView {
  goodsReceiptId: number; warehouseName: string; locationCode: string; locationPath: string; qty: number; receiptDatetime: string;
}
export type LotPutAway = MaterialLotPutAwayView & { putawayModeCode: string | null };

/** LOT 마다 적치한 자리 — 살아 있는 입고 한 줄이 한 자리고 적치한 순이다. 지시로 적치를 끝냈으면 그 실제 위치, 지시가 남았으면 아직 적치가 아니다. */
export async function putAwaysOf(prisma: PrismaService, lotIds: readonly bigint[]): Promise<Map<bigint, LotPutAway[]>> {
  const byLot = new Map<bigint, LotPutAway[]>();
  if (lotIds.length === 0) return byLot;
  const place = { select: { location_id: true, location_code: true, warehouse: { select: { warehouse_name: true } } } } as const;
  const lines = await prisma.goods_receipt_line.findMany({
    where: {
      lot_id: { in: [...lotIds] }, goods_receipt: { status_code: { in: ['POSTED', 'CANCEL_REQUESTED'] } },
      putaway_task: { none: { status_code: 'PENDING' } },
    },
    orderBy: [{ goods_receipt: { receipt_datetime: 'asc' } }, { goods_receipt_line_id: 'asc' }],
    select: {
      lot_id: true, receipt_qty: true, putaway_mode_code: true, location: place,
      goods_receipt: { select: { goods_receipt_id: true, receipt_datetime: true } },
      putaway_task: { where: { actual_location_id: { not: null } }, select: { location_putaway_task_actual_location_idTolocation: place }, take: 1 },
    },
  });
  const rows = lines.map((line) => ({ line, at: line.putaway_task[0]?.location_putaway_task_actual_location_idTolocation ?? line.location }));
  const paths = await locationPaths(prisma, rows.map((row) => row.at.location_id));
  for (const { line, at } of rows) {
    const lotId = line.lot_id as bigint;
    byLot.set(lotId, [...(byLot.get(lotId) ?? []), {
      goodsReceiptId: Number(line.goods_receipt.goods_receipt_id), warehouseName: at.warehouse.warehouse_name, locationCode: at.location_code,
      locationPath: paths.get(at.location_id) ?? at.location_code, qty: line.receipt_qty.toNumber(),
      receiptDatetime: line.goods_receipt.receipt_datetime.toISOString(), putawayModeCode: line.putaway_mode_code,
    }]);
  }
  return byLot;
}

export function putAwayViews(rows: readonly LotPutAway[] = []): MaterialLotPutAwayView[] {
  return rows.map(({ putawayModeCode: _mode, ...view }) => view);
}

/** 어떤 수량이 박스 몇 개인지 — 덜 찬 박스도 하나로 센다. 박스 수를 적지 않은 LOT 은 비운다. */
export function boxesOf(qty: Prisma.Decimal, lot: { box_count: number | null; qty_per_box: Prisma.Decimal | null }): { boxCount: number | null; qtyPerBox: number | null } {
  if (lot.box_count === null || lot.qty_per_box === null) return { boxCount: null, qtyPerBox: null };
  return { boxCount: qty.dividedBy(lot.qty_per_box).ceil().toNumber(), qtyPerBox: lot.qty_per_box.toNumber() };
}
