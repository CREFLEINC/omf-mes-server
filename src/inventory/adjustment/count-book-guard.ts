import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, ErrorItem, field } from '../../common/errors';
import { PrismaService } from '../../prisma/prisma.service';
import {
  APPROVAL_TYPE,
  InventoryAdjustmentCreate,
  TARGET_TYPE,
  assertCountLinesFree,
  lockLinkedCount,
} from './inventory-adjustment-rules';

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
 * 반영 직전(같은 트랜잭션) — 장부가 달라졌으면 반영하지 않는다. 보통은 `realignStaleDraft` 가 먼저 다시 맞춰 두므로
 * 여기 걸리는 것은 그 사이 재고가 또 움직인 경우뿐이다 — 다시 반영하면 다시 맞춘다(omf-all-around#412).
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
    `실사한 뒤 재고가 ${book.system.toString()} → ${book.onHand.toString()}(으)로 바뀌어 반영하지 않았습니다. 다시 반영해 주세요. (${book.label})`,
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

type DraftLine = Prisma.inventory_adjustment_lineGetPayload<{
  select: {
    inventory_adjustment_line_id: true; inventory_count_line_id: true; location_id: true; item_id: true;
    lot_id: true; uom_id: true; adjustment_qty: true;
  };
}>;

/**
 * 반영 직전(별도 트랜잭션) — 결재를 거치지 않은 등록 전표의 실사 줄 장부가 지금 재고와 달라졌으면, 실사 줄 장부를 지금 재고로,
 * 조정 줄 수량을 실사 수량에 맞는 값으로 다시 맞춰 «저장»하고 반영하지 않는다(omf-all-around#412). 차이가 없어진 줄은 뺀다.
 * 화면에 등록 전표의 수량을 고치는 곳이 없어, 거절만 하면 전표가 실사 줄을 잠근 채 남아 실사를 마감할 수 없다.
 * ⛔ 결재가 걸린 전표는 손대지 않는다 — 승인자가 본 수량을 바꾸지 않는다(결재받은 수량 그대로 반영된다).
 */
export async function realignStaleDraft(
  prisma: PrismaService,
  inventoryAdjustmentId: number,
  version: number,
): Promise<void> {
  const stale = await prisma.$transaction(async (tx) => {
    const [header] = await tx.$queryRaw<{ status_code: string; inventory_count_id: bigint | null; version_no: number }[]>`
      SELECT status_code, inventory_count_id, version_no FROM inventory.inventory_adjustment
       WHERE inventory_adjustment_id = ${inventoryAdjustmentId} FOR UPDATE`;
    // 버전이 어긋나면 손대지 않는다 — 낡은 화면의 요청은 반영 쪽이 409 로 돌려보낸다.
    if (header === undefined || header.version_no !== version) return [];
    if (header.status_code !== 'REGISTERED' || header.inventory_count_id == null) return [];
    if (await hasApprovalRequest(tx, inventoryAdjustmentId)) return [];
    const lines = await tx.inventory_adjustment_line.findMany({
      where: { inventory_adjustment_id: inventoryAdjustmentId },
      orderBy: { line_no: 'asc' },
      select: {
        inventory_adjustment_line_id: true, inventory_count_line_id: true, location_id: true, item_id: true,
        lot_id: true, uom_id: true, adjustment_qty: true,
      },
    });
    if (!lines.some((line) => line.inventory_count_line_id !== null)) return [];
    // 실사 저장과 줄을 세운다 — 실사 저장도 헤더를 `FOR UPDATE` 로 잡는다(lockLinkedCount 와 같은 자물쇠).
    await tx.$queryRaw`SELECT inventory_count_id FROM inventory.inventory_count WHERE inventory_count_id = ${header.inventory_count_id} FOR UPDATE`;
    const found = await staleCountBooks(tx, lines.map(linkedOf));
    for (const book of found) await realignLine(tx, lines, book);
    if (found.length > 0) {
      await tx.inventory_adjustment.update({
        where: { inventory_adjustment_id: inventoryAdjustmentId },
        data: { version_no: { increment: 1 } },
      });
    }
    return found;
  });
  if (stale.length === 0) return;
  throw new ContractException(HttpStatus.BAD_REQUEST, stale.map((book): ErrorItem => {
    const variance = book.counted.minus(book.onHand);
    const result = variance.isZero()
      ? `실사 수량 ${book.counted.toString()}과 같아져 이 줄을 전표에서 뺐습니다.`
      : `조정 수량을 ${variance.toString()}(으)로 다시 맞췄습니다. 확인한 뒤 다시 반영하세요.`;
    return field(
      `lines[${book.index}].adjustmentQty`,
      ERROR_CODE.STATE_LOCKED,
      `실사한 뒤 재고가 ${book.system.toString()} → ${book.onHand.toString()}(으)로 바뀌어 ${result} (${book.label})`,
    );
  }));
}

/** 결재 요청이 하나라도 걸렸는가 — 진행 중·승인·반려 모두. */
export async function hasApprovalRequest(
  tx: Pick<Prisma.TransactionClient, 'approval_request'>,
  inventoryAdjustmentId: number | bigint,
): Promise<boolean> {
  const request = await tx.approval_request.findFirst({
    where: { target_type_code: TARGET_TYPE, target_id: BigInt(inventoryAdjustmentId), approval_type_code: APPROVAL_TYPE },
    select: { approval_request_id: true },
  });
  return request !== null;
}

const linkedOf = (line: DraftLine): CountLinkedLine => ({
  inventoryCountLineId: line.inventory_count_line_id,
  locationId: line.location_id,
  itemId: line.item_id,
  lotId: line.lot_id,
  uomId: line.uom_id,
  adjustmentQty: line.adjustment_qty,
});

/** 실사 줄 하나에 걸린 조정 줄을 한 줄로 — 수량은 실사 수량 − 지금 재고, 0 이면 뺀다. 실사 줄 장부는 지금 재고로. */
async function realignLine(tx: Prisma.TransactionClient, lines: DraftLine[], book: StaleBook): Promise<void> {
  await realignAdjustmentLines(tx, lines, book.countLineId, book.counted.minus(book.onHand));
  await tx.inventory_count_line.update({
    where: { inventory_count_line_id: book.countLineId },
    data: { system_qty: book.onHand },
  });
}

/** 한 전표에서 실사 줄 하나에 걸린 조정 줄을 첫 줄 하나로 — 수량은 `variance`, 0 이면 그 줄도 뺀다. */
async function realignAdjustmentLines(
  tx: Prisma.TransactionClient,
  lines: Pick<DraftLine, 'inventory_adjustment_line_id' | 'inventory_count_line_id'>[],
  countLineId: bigint,
  variance: Prisma.Decimal,
): Promise<void> {
  const [first, ...rest] = lines.filter((line) => line.inventory_count_line_id === countLineId);
  if (first === undefined) return;
  const removed = [...rest, ...(variance.isZero() ? [first] : [])].map((line) => line.inventory_adjustment_line_id);
  if (removed.length > 0) {
    await tx.inventory_adjustment_line.deleteMany({ where: { inventory_adjustment_line_id: { in: removed } } });
  }
  if (!variance.isZero()) {
    await tx.inventory_adjustment_line.update({
      where: { inventory_adjustment_line_id: first.inventory_adjustment_line_id },
      data: { adjustment_qty: variance },
    });
  }
}

/**
 * 실사 저장(같은 트랜잭션) — 결재를 올리지 않은 등록 전표가 잡은 줄을 다시 셌으면, 그 전표의 조정 수량을 새 차이
 * (실사 수량 − 다시 읽은 장부)로 맞춘다. 차이가 없어진 줄은 전표에서 뺀다(omf-all-around#451 · #412 와 같은 규칙).
 * 줄이 모두 빠진 전표는 `realignStaleDraft` 와 같이 빈 등록 전표로 남는다 — 반영은 「라인 1건 이상」에서 막히고 실사 줄을 잡지 않는다.
 * 전표 버전을 올린다 — 낡은 화면의 반영 · 상신은 409 로 다시 읽게 한다.
 */
export async function realignDraftsToCount(
  tx: Prisma.TransactionClient,
  recounted: { countLineId: bigint; inventoryAdjustmentId: bigint; variance: Prisma.Decimal }[],
): Promise<void> {
  const byAdjustment = new Map<bigint, typeof recounted>();
  for (const entry of recounted) {
    byAdjustment.set(entry.inventoryAdjustmentId, [...(byAdjustment.get(entry.inventoryAdjustmentId) ?? []), entry]);
  }
  for (const [inventoryAdjustmentId, entries] of byAdjustment) {
    const lines = await tx.inventory_adjustment_line.findMany({
      where: { inventory_adjustment_id: inventoryAdjustmentId },
      orderBy: { line_no: 'asc' },
      select: { inventory_adjustment_line_id: true, inventory_count_line_id: true },
    });
    for (const entry of entries) await realignAdjustmentLines(tx, lines, entry.countLineId, entry.variance);
    await tx.inventory_adjustment.update({
      where: { inventory_adjustment_id: inventoryAdjustmentId },
      data: { version_no: { increment: 1 } },
    });
  }
}

/**
 * 반려 뒤 다시 상신(같은 트랜잭션) — 반려된 전표는 실사 줄을 놓아 주므로(omf-all-around#451) 그 사이 줄을 다시 세었거나
 * 다른 전표가 그 차이를 담았을 수 있다. 그런 전표를 다시 올려 승인되면 옛 차이가 그대로(또는 두 번) 반영된다 — 막는다.
 * 반려로만 끝난 전표만 묻는다 — 처음 상신 · 결재 중 · 승인된 전표는 줄을 잡고 있어 바뀔 수 없었다.
 */
export async function assertResubmittable(
  tx: Prisma.TransactionClient,
  inventoryAdjustmentId: number,
): Promise<void> {
  const requests = await tx.approval_request.findMany({
    where: { target_type_code: TARGET_TYPE, target_id: BigInt(inventoryAdjustmentId), approval_type_code: APPROVAL_TYPE },
    select: { status_code: true },
  });
  if (requests.length === 0 || requests.some((request) => request.status_code !== 'REJECTED')) return;
  const lines = await tx.inventory_adjustment_line.findMany({
    where: { inventory_adjustment_id: BigInt(inventoryAdjustmentId), inventory_count_line_id: { not: null } },
    orderBy: { line_no: 'asc' },
    select: {
      inventory_count_line_id: true,
      adjustment_qty: true,
      item: { select: { item_code: true } },
      lot: { select: { lot_no: true } },
      inventory_count_line: { select: { inventory_count_id: true, variance_qty: true } },
    },
  });
  const countId = lines[0]?.inventory_count_line?.inventory_count_id;
  if (countId === undefined) return;
  // 실사 저장과 줄을 세운다 — 전표 → 실사 순서(치환 · 반영과 같다).
  await tx.$queryRaw`SELECT inventory_count_id FROM inventory.inventory_count WHERE inventory_count_id = ${countId} FOR UPDATE`;
  const countLineIds = [...new Set(lines.flatMap((line) => line.inventory_count_line_id === null ? [] : [line.inventory_count_line_id]))];
  const [newer, fresh] = await Promise.all([
    tx.inventory_adjustment_line.findMany({
      where: {
        inventory_count_line_id: { in: countLineIds },
        inventory_adjustment_id: { gt: BigInt(inventoryAdjustmentId) },
        inventory_adjustment: { status_code: { not: 'CANCELLED' } },
      },
      select: { inventory_count_line_id: true },
    }),
    tx.inventory_count_line.findMany({
      where: { inventory_count_line_id: { in: countLineIds } },
      select: { inventory_count_line_id: true, variance_qty: true },
    }),
  ]);
  const taken = new Set(newer.map((row) => row.inventory_count_line_id));
  const varianceOf = new Map(fresh.map((row) => [row.inventory_count_line_id, row.variance_qty]));
  const errors: ErrorItem[] = [];
  for (const countLineId of countLineIds) {
    const own = lines.filter((line) => line.inventory_count_line_id === countLineId);
    const qty = own.reduce((sum, line) => sum.plus(line.adjustment_qty), new Prisma.Decimal(0));
    const variance = varianceOf.get(countLineId);
    if (!taken.has(countLineId) && variance != null && qty.eq(variance)) continue;
    const [{ item, lot }] = own;
    errors.push(field('lines', ERROR_CODE.STATE_LOCKED,
      `실사 차이가 바뀌어 이 전표는 다시 상신할 수 없습니다. 남은 차이는 새 재고 조정으로 반영하세요. (${lot === null ? item.item_code : `${item.item_code} · ${lot.lot_no}`})`));
  }
  if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
}
