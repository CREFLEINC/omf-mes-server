import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, ErrorItem, field } from '../../common/errors';

export interface CountLinkedLine {
  inventoryCountLineId: bigint | null;
  locationId: bigint;
  itemId: bigint;
  lotId: bigint | null;
  uomId: bigint;
  adjustmentQty: Prisma.Decimal;
}

interface BookRow {
  system_qty: Prisma.Decimal;
  counted_qty: Prisma.Decimal;
  on_hand_qty: Prisma.Decimal;
  item_code: string;
  lot_no: string | null;
}

/**
 * 실사 차이로 만든 조정 줄은 «센 순간의 장부»를 기준으로 증감을 정했다(omf-all-around#411).
 * 그 뒤 재고가 또 움직였는데 증감을 그대로 반영하면 실사 수량과 어긋난 재고가 남는다 — 반영하지 않는다.
 * 단, 줄 수량을 고쳐 반영 뒤 재고가 실사 수량과 같아지면 통과한다(등록된 조정은 실사 줄을 잠가 다시 셀 수 없다).
 */
export async function assertCountBookCurrent(
  tx: Prisma.TransactionClient,
  lines: CountLinkedLine[],
): Promise<void> {
  const byCountLine = new Map<bigint, { line: CountLinkedLine; index: number; qty: Prisma.Decimal }>();
  lines.forEach((line, index) => {
    if (line.inventoryCountLineId === null) return;
    const seen = byCountLine.get(line.inventoryCountLineId);
    byCountLine.set(line.inventoryCountLineId, {
      line: seen?.line ?? line,
      index: seen?.index ?? index,
      qty: (seen?.qty ?? new Prisma.Decimal(0)).plus(line.adjustmentQty),
    });
  });
  const errors: ErrorItem[] = [];
  for (const [countLineId, { line, index, qty }] of byCountLine) {
    const [row] = await tx.$queryRaw<BookRow[]>`
      SELECT c.system_qty, c.counted_qty, i.item_code, l.lot_no,
             COALESCE((SELECT SUM(b.on_hand_qty) FROM inventory.inventory_balance b
                        WHERE b.location_id = ${line.locationId} AND b.item_id = ${line.itemId}
                          AND b.lot_id IS NOT DISTINCT FROM ${line.lotId}::bigint AND b.uom_id = ${line.uomId}), 0) AS on_hand_qty
        FROM inventory.inventory_count_line c
        JOIN mdm.item i ON i.item_id = c.item_id
        LEFT JOIN trace.lot l ON l.lot_id = c.lot_id
       WHERE c.inventory_count_line_id = ${countLineId}`;
    if (row === undefined) continue;
    const onHand = new Prisma.Decimal(row.on_hand_qty);
    const counted = new Prisma.Decimal(row.counted_qty);
    if (onHand.eq(row.system_qty) || onHand.plus(qty).eq(counted)) continue;
    const label = row.lot_no === null ? row.item_code : `${row.item_code} · ${row.lot_no}`;
    errors.push(field(
      `lines[${index}].adjustmentQty`,
      ERROR_CODE.STATE_LOCKED,
      `실사한 뒤 재고가 ${new Prisma.Decimal(row.system_qty).toString()} → ${onHand.toString()}(으)로 바뀌어 반영하지 않았습니다. `
        + `실사 수량 ${counted.toString()}에 맞추려면 조정 수량을 ${counted.minus(onHand).toString()}(으)로 고친 뒤 반영하세요. (${label})`,
    ));
  }
  if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
}
