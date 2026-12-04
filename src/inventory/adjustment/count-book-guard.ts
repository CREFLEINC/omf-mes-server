import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, ErrorItem, field } from '../../common/errors';
import { PrismaService } from '../../prisma/prisma.service';
import { InventoryAdjustmentCreate, assertCountLinesFree, lockLinkedCount } from './inventory-adjustment-rules';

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

interface StaleBook {
  countLineId: bigint;
  index: number;
  system: Prisma.Decimal;
  onHand: Prisma.Decimal;
  counted: Prisma.Decimal;
  label: string;
}

/**
 * 실사 차이로 만든 조정 줄 가운데 «센 순간의 장부»가 지금 재고와 달라진 것(omf-all-around#411).
 * 줄 수량을 고쳐 반영 뒤 재고가 실사 수량과 같아지면 달라진 것으로 치지 않는다.
 */
async function staleCountBooks(
  tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
  lines: CountLinkedLine[],
): Promise<StaleBook[]> {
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
  const stale: StaleBook[] = [];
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
    stale.push({ countLineId, index, system: new Prisma.Decimal(row.system_qty), onHand, counted, label });
  }
  return stale;
}

/**
 * 반영 직전 — 장부가 달라졌으면 반영하지 않는다(전표는 등록 상태로 남고 실사 줄을 잠그므로 줄 수량을 고치는 길을 알린다).
 */
export async function assertCountBookCurrent(
  tx: Prisma.TransactionClient,
  lines: CountLinkedLine[],
): Promise<void> {
  const stale = await staleCountBooks(tx, lines);
  if (stale.length === 0) return;
  throw new ContractException(HttpStatus.BAD_REQUEST, stale.map((book): ErrorItem => field(
    `lines[${book.index}].adjustmentQty`,
    ERROR_CODE.STATE_LOCKED,
    `실사한 뒤 재고가 ${book.system.toString()} → ${book.onHand.toString()}(으)로 바뀌어 반영하지 않았습니다. `
      + `실사 수량 ${book.counted.toString()}에 맞추려면 조정 수량을 ${book.counted.minus(book.onHand).toString()}(으)로 고친 뒤 반영하세요. (${book.label})`,
  )));
}

/**
 * 등록 직전 — 장부가 달라진 실사 줄은 장부를 지금 재고로 다시 맞춰 «저장»하고 등록하지 않는다(omf-all-around#411).
 * 실사 차이 조정 창은 수량을 실사 차이로 고정하므로, 창을 다시 열면 새 차이가 실린다. 전표를 남기지 않아 실사 줄도 잠기지 않는다.
 */
export async function refreshStaleCountBooks(prisma: PrismaService, input: InventoryAdjustmentCreate): Promise<void> {
  if (input.inventoryCountId == null || !input.lines.some((line) => line.inventoryCountLineId != null)) return;
  const lines = input.lines.map((line): CountLinkedLine => ({
    inventoryCountLineId: line.inventoryCountLineId == null ? null : BigInt(line.inventoryCountLineId),
    locationId: BigInt(line.locationId),
    itemId: BigInt(line.itemId),
    lotId: line.lotId == null ? null : BigInt(line.lotId),
    uomId: BigInt(line.uomId),
    adjustmentQty: new Prisma.Decimal(line.adjustmentQty),
  }));
  const stale = await prisma.$transaction(async (tx) => {
    await lockLinkedCount(tx, input.inventoryCountId, input.lines);
    await assertCountLinesFree(tx, input.lines, 'lines');
    const found = await staleCountBooks(tx, lines);
    for (const book of found) {
      await tx.inventory_count_line.update({
        where: { inventory_count_line_id: book.countLineId },
        data: { system_qty: book.onHand },
      });
    }
    return found;
  });
  if (stale.length === 0) return;
  throw new ContractException(HttpStatus.BAD_REQUEST, stale.map((book): ErrorItem => {
    const variance = book.counted.minus(book.onHand);
    const result = variance.isZero()
      ? `실사 수량 ${book.counted.toString()}과 같아져 조정할 차이가 없어졌습니다.`
      : `실사 차이를 ${variance.toString()}(으)로 다시 맞췄습니다. 조정 창을 다시 열어 확인한 뒤 반영하세요.`;
    return field(
      `lines[${book.index}].adjustmentQty`,
      ERROR_CODE.STATE_LOCKED,
      `실사한 뒤 재고가 ${book.system.toString()} → ${book.onHand.toString()}(으)로 바뀌어 ${result} (${book.label})`,
    );
  }));
}
