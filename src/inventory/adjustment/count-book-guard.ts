import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, ErrorItem, field } from '../../common/errors';
import { DocumentStateService } from '../../core/document-state';
import { PrismaService } from '../../prisma/prisma.service';
import {
  APPROVAL_TYPE,
  InventoryAdjustmentCreate,
  TARGET_TYPE,
  assertCountLinesFree,
  lockLinkedCount,
} from './inventory-adjustment-rules';
import { CountLineBook, countLineBooks } from './count-book';

export interface CountLinkedLine {
  inventoryCountLineId: bigint | null;
  locationId: bigint;
  itemId: bigint;
  lotId: bigint | null;
  uomId: bigint;
  adjustmentQty: Prisma.Decimal;
}

interface StaleBook extends CountLineBook {
  index: number;
}

/** 그 차이를 지금 반영할 수 없는 줄 — `recount` 면 다시 세어야 풀리고, 아니면 출고를 확정하면 풀린다. */
interface BlockedLine {
  recount: boolean;
  error: ErrorItem;
}

/**
 * 실사 차이로 만든 조정 줄 가운데 저장된 장부가 다시 계산한 «센 순간의 장부»와 달라진 것(omf-all-around#411) — 센 뒤 다른 조정이
 * 반영됐거나, 세기 전 입출고가 뒤늦게 올라온 경우다. 센 뒤의 정상 입출고는 장부 계산에서 빠져 여기 걸리지 않는다.
 * 줄 수량을 고쳐 반영 뒤 재고가 「센 수량 + 센 뒤 이동」과 같아지면 달라진 것으로 치지 않는다.
 */
async function inspectCountBooks(
  tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
  lines: CountLinkedLine[],
): Promise<{ stale: StaleBook[]; blocked: BlockedLine[] }> {
  const byCountLine = new Map<bigint, { index: number; qty: Prisma.Decimal }>();
  lines.forEach((line, index) => {
    if (line.inventoryCountLineId === null) return;
    const seen = byCountLine.get(line.inventoryCountLineId);
    byCountLine.set(line.inventoryCountLineId, {
      index: seen?.index ?? index,
      qty: (seen?.qty ?? new Prisma.Decimal(0)).plus(line.adjustmentQty),
    });
  });
  const books = await countLineBooks(tx, [...byCountLine.keys()]);
  const blocked: BlockedLine[] = [];
  const stale: StaleBook[] = [];
  for (const [countLineId, { index, qty }] of byCountLine) {
    const book = books.get(countLineId);
    if (book === undefined) continue;
    const message = blockedMessage(book);
    if (message !== null) blocked.push({ recount: book.doubt !== null, error: field(lineField(index), ERROR_CODE.STATE_LOCKED, message) });
    else if (!book.book.eq(book.saved) && !book.book.plus(qty).eq(book.counted)) stale.push({ ...book, index });
  }
  return { stale, blocked };
}

const lineField = (index: number): string => `lines[${index}].adjustmentQty`;

/** 달라진 장부만 돌려준다. 차이를 믿을 수 없는 줄이 있으면 던진다 — 무엇을 고쳐 저장하기 전이다. */
async function staleCountBooks(
  tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
  lines: CountLinkedLine[],
): Promise<StaleBook[]> {
  const { stale, blocked } = await inspectCountBooks(tx, lines);
  if (blocked.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, blocked.map((line) => line.error));
  return stale;
}

/** 지금은 그 차이를 반영할 수 없는 까닭 — 다시 세거나 피킹을 끝내야 한다. */
function blockedMessage(book: CountLineBook): string | null {
  switch (book.doubt) {
    case 'UNCLEAR':
      return `실사한 뒤 실물이 움직였는지 알 수 없는 기록이 있습니다. 이 위치를 다시 세어 저장하세요. (${book.label})`;
    case 'LATE_OUT':
      return `실사할 때 이미 나가 있던 물건을 뒤늦게 출고 처리했을 수 있습니다. 이 위치를 다시 세어 저장하세요. (${book.label})`;
    case 'LATE_IN':
      return `실사할 때 이미 들어와 있던 물건을 뒤늦게 입고 처리했을 수 있습니다. 이 위치를 다시 세어 저장하세요. (${book.label})`;
  }
  // 피킹은 재고를 줄이지 않는다 — 피킹한 실물이 빠진 채로 셌으면 지금 반영한 뒤 출고 확정이 같은 수량을 또 뺀다.
  if (book.picked.gt(0)) {
    return `피킹만 하고 출고 확정하지 않은 수량 ${book.picked.toString()}이 있습니다. 출고를 확정한 뒤 다시 시도하세요. (${book.label})`;
  }
  return null;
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
    lineField(book.index),
    ERROR_CODE.STATE_LOCKED,
    `실사할 때의 장부가 ${book.saved.toString()} → ${book.book.toString()}(으)로 바뀌어 반영하지 않았습니다. 다시 반영해 주세요. (${book.label})`,
  )));
}

/**
 * 등록 직전 — 장부가 달라진 실사 줄은 장부를 다시 계산해 «저장»하고 등록하지 않는다(omf-all-around#411).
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
        data: { system_qty: book.book },
      });
    }
    return found;
  });
  if (stale.length === 0) return;
  throw new ContractException(HttpStatus.BAD_REQUEST, stale.map((book): ErrorItem => {
    const variance = book.counted.minus(book.book);
    const result = variance.isZero()
      ? `실사 수량 ${book.counted.toString()}과 같아져 조정할 차이가 없어졌습니다.`
      : `실사 차이를 ${variance.toString()}(으)로 다시 맞췄습니다. 조정 창을 다시 열어 확인한 뒤 반영하세요.`;
    return field(
      lineField(book.index),
      ERROR_CODE.STATE_LOCKED,
      `실사할 때의 장부가 ${book.saved.toString()} → ${book.book.toString()}(으)로 바뀌어 ${result} (${book.label})`,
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
 * 반영 직전(별도 트랜잭션) — 결재를 거치지 않은 등록 전표의 실사 줄 장부가 달라졌으면(`staleCountBooks`), 실사 줄 장부를 다시 계산한 값으로,
 * 조정 줄 수량을 새 차이로 다시 맞춰 «저장»하고 반영하지 않는다(omf-all-around#412). 차이가 없어진 줄은 뺀다.
 * 화면에 등록 전표의 수량을 고치는 곳이 없어, 거절만 하면 전표가 실사 줄을 잠근 채 남아 실사를 마감할 수 없다.
 * ⛔ 결재가 걸린 전표의 수량은 바꾸지 않는다 — 승인자가 본 수량이다. 승인된 수량이 더는 맞지 않으면 전표를 취소한다(`cancelOutdatedApproval`).
 */
export async function realignStaleDraft(
  prisma: PrismaService,
  documentState: DocumentStateService,
  inventoryAdjustmentId: number,
  version: number,
): Promise<void> {
  let cancelled = false;
  let outdated: ErrorItem[] = [];
  const stale = await prisma.$transaction(async (tx) => {
    const [header] = await tx.$queryRaw<{ status_code: string; inventory_count_id: bigint | null; version_no: number }[]>`
      SELECT status_code, inventory_count_id, version_no FROM inventory.inventory_adjustment
       WHERE inventory_adjustment_id = ${inventoryAdjustmentId} FOR UPDATE`;
    // 버전이 어긋나면 손대지 않는다 — 낡은 화면의 요청은 반영 쪽이 409 로 돌려보낸다.
    if (header === undefined || header.version_no !== version) return [];
    if (header.status_code !== 'REGISTERED' || header.inventory_count_id == null) return [];
    const approval = await approvalOf(tx, inventoryAdjustmentId);
    if (approval === 'CLOSED') return [];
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
    if (approval === 'APPROVED') {
      outdated = await cancelOutdatedApproval(tx, documentState, inventoryAdjustmentId, lines.map(linkedOf));
      return [];
    }
    const found = await staleCountBooks(tx, lines.map(linkedOf));
    for (const book of found) await realignLine(tx, lines, book);
    if (found.length > 0) {
      // 줄이 모두 빠지면 빈 전표로 남기지 않고 같은 트랜잭션에서 취소완료로 닫는다(omf-all-around#451).
      cancelled = (await tx.inventory_adjustment_line.count({ where: { inventory_adjustment_id: inventoryAdjustmentId } })) === 0;
      await tx.inventory_adjustment.update({
        where: { inventory_adjustment_id: inventoryAdjustmentId },
        data: {
          version_no: { increment: 1 },
          ...(cancelled ? { status_code: cancelTarget(documentState, 'adjustment-system-cancel-on-post') } : {}),
        },
      });
    }
    return found;
  });
  if (outdated.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, outdated);
  if (stale.length === 0) return;
  throw new ContractException(HttpStatus.BAD_REQUEST, stale.map((book): ErrorItem => {
    const variance = book.counted.minus(book.book);
    const result = variance.isZero()
      ? `실사 수량 ${book.counted.toString()}과 같아져 이 줄을 전표에서 뺐습니다.${cancelled ? ' 남은 줄이 없어 전표를 취소했습니다.' : ''}`
      : `조정 수량을 ${variance.toString()}(으)로 다시 맞췄습니다. 확인한 뒤 다시 반영하세요.`;
    return field(
      lineField(book.index),
      ERROR_CODE.STATE_LOCKED,
      `실사할 때의 장부가 ${book.saved.toString()} → ${book.book.toString()}(으)로 바뀌어 ${result} (${book.label})`,
    );
  }));
}

const OUTDATED_APPROVAL = '결재받은 수량과 맞지 않습니다. 새 전표로 다시 결재를 올리세요.';

/**
 * 승인된 전표의 수량이 더는 맞지 않으면 전표를 취소완료로 닫고 까닭을 돌려준다(2026-12-28 사용자 결정) — 그대로 반영하면 같은 부족분을
 * 두 번 빼고, 막기만 하면 승인된 전표는 고칠 수도 실사 줄을 다시 셀 수도 없어 실사를 마감하지 못한다. 전표째 닫으므로 다른 줄도 다시 올려야 한다.
 * 출고 확정을 기다리는 줄은 취소하지 않는다 — 확정하면 풀린다(반영 직전 검사가 막는다).
 */
async function cancelOutdatedApproval(
  tx: Prisma.TransactionClient,
  documentState: DocumentStateService,
  inventoryAdjustmentId: number,
  lines: CountLinkedLine[],
): Promise<ErrorItem[]> {
  const { stale, blocked } = await inspectCountBooks(tx, lines);
  const reasons = [
    ...blocked.filter((line) => line.recount).map((line) => line.error),
    ...stale.map((book): ErrorItem => field(
      lineField(book.index),
      ERROR_CODE.STATE_LOCKED,
      `실사할 때의 장부가 ${book.saved.toString()} → ${book.book.toString()}(으)로 바뀌어 ${OUTDATED_APPROVAL} (${book.label})`,
    )),
  ];
  if (reasons.length === 0) return [];
  await tx.inventory_adjustment.update({
    where: { inventory_adjustment_id: inventoryAdjustmentId },
    data: { version_no: { increment: 1 }, status_code: cancelTarget(documentState, 'adjustment-system-cancel-on-post') },
  });
  return reasons.map((item) => ({ ...item, message: `결재받은 전표를 취소했습니다. ${item.message}` }));
}

/** 결재 요청의 모습 — `CLOSED` 는 진행 중 · 반려라 반영 쪽이 막는다. 승인이 하나라도 있으면 통과하는 것은 `assertApproved` 와 같다. */
async function approvalOf(
  tx: Pick<Prisma.TransactionClient, 'approval_request'>,
  inventoryAdjustmentId: number | bigint,
): Promise<'NONE' | 'APPROVED' | 'CLOSED'> {
  const requests = await tx.approval_request.findMany({
    where: { target_type_code: TARGET_TYPE, target_id: BigInt(inventoryAdjustmentId), approval_type_code: APPROVAL_TYPE },
    select: { status_code: true },
  });
  if (requests.length === 0) return 'NONE';
  return requests.some((request) => request.status_code === 'APPROVED') ? 'APPROVED' : 'CLOSED';
}

const linkedOf = (line: DraftLine): CountLinkedLine => ({
  inventoryCountLineId: line.inventory_count_line_id,
  locationId: line.location_id,
  itemId: line.item_id,
  lotId: line.lot_id,
  uomId: line.uom_id,
  adjustmentQty: line.adjustment_qty,
});

/** 실사 줄 하나에 걸린 조정 줄을 한 줄로 — 수량은 실사 수량 − 센 순간의 장부, 0 이면 뺀다. */
async function realignLine(tx: Prisma.TransactionClient, lines: DraftLine[], book: StaleBook): Promise<void> {
  await realignAdjustmentLines(tx, lines, book.countLineId, book.counted.minus(book.book));
  await tx.inventory_count_line.update({
    where: { inventory_count_line_id: book.countLineId },
    data: { system_qty: book.book },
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
 * 실사 저장(같은 트랜잭션) — 결재를 올리지 않았거나 반려된 등록 전표가 잡은 줄을 다시 셌으면, 그 전표의 조정 수량을 새 차이
 * (실사 수량 − 다시 읽은 장부)로 맞춘다. 차이가 없어진 줄은 전표에서 뺀다(omf-all-around#451 · #412 와 같은 규칙).
 * 줄이 모두 빠진 전표는 같은 트랜잭션에서 취소완료(CANCELLED)로 닫는다 — 빈 전표는 반영이 「라인 1건 이상」에서 막히기만 한다.
 * 전표 버전을 올린다 — 낡은 화면의 반영 · 상신은 409 로 다시 읽게 한다. 반려 전표는 맞춘 수량으로 다시 상신한다.
 */
export async function realignDraftsToCount(
  tx: Prisma.TransactionClient,
  documentState: DocumentStateService,
  recounted: { countLineId: bigint; inventoryAdjustmentId: bigint; variance: Prisma.Decimal }[],
): Promise<void> {
  const byAdjustment = new Map<bigint, typeof recounted>();
  for (const entry of recounted) {
    byAdjustment.set(entry.inventoryAdjustmentId, [...(byAdjustment.get(entry.inventoryAdjustmentId) ?? []), entry]);
  }
  for (const [inventoryAdjustmentId, entries] of byAdjustment) {
    await assertStillDraft(tx, inventoryAdjustmentId);
    const lines = await tx.inventory_adjustment_line.findMany({
      where: { inventory_adjustment_id: inventoryAdjustmentId },
      orderBy: { line_no: 'asc' },
      select: { inventory_adjustment_line_id: true, inventory_count_line_id: true },
    });
    for (const entry of entries) await realignAdjustmentLines(tx, lines, entry.countLineId, entry.variance);
    const remaining = await tx.inventory_adjustment_line.count({ where: { inventory_adjustment_id: inventoryAdjustmentId } });
    await tx.inventory_adjustment.update({
      where: { inventory_adjustment_id: inventoryAdjustmentId },
      data: {
        version_no: { increment: 1 },
        ...(remaining === 0 ? { status_code: cancelTarget(documentState, 'adjustment-system-cancel') } : {}),
      },
    });
  }
}

/**
 * 수량을 맞추기 직전에 전표를 잠그고 다시 본다 — 줄 상태를 읽은 뒤 그 사이 상신 · 반영됐으면 승인자가 본 수량이나 반영한
 * 수량을 바꾸게 된다. 그런 전표는 맞추지 않고 저장을 막는다(다시 읽고 저장하면 그 줄은 잠김 · 반영으로 갈린다).
 */
async function assertStillDraft(tx: Prisma.TransactionClient, inventoryAdjustmentId: bigint): Promise<void> {
  const [header] = await tx.$queryRaw<{ inventory_adjustment_no: string; status_code: string }[]>`
    SELECT inventory_adjustment_no, status_code
      FROM inventory.inventory_adjustment
     WHERE inventory_adjustment_id = ${inventoryAdjustmentId}
       FOR UPDATE`;
  const open = header?.status_code === 'REGISTERED'
    ? await tx.approval_request.findFirst({
      where: {
        target_type_code: TARGET_TYPE,
        approval_type_code: APPROVAL_TYPE,
        target_id: inventoryAdjustmentId,
        status_code: { in: ['PENDING', 'APPROVED'] },
      },
      select: { approval_request_id: true },
    })
    : null;
  if (header?.status_code === 'REGISTERED' && open === null) return;
  throw new ContractException(HttpStatus.BAD_REQUEST, [field(
    'lines',
    ERROR_CODE.STATE_LOCKED,
    `조정 전표 ${header?.inventory_adjustment_no ?? ''}의 상태가 바뀌어 실사 수량을 바꿀 수 없습니다. 다시 조회한 뒤 저장하세요.`,
  )]);
}

/** 빈 전표 시스템 취소의 다음 상태 — 두 길 모두 등록 전표만 다시 맞추므로 출발 상태는 늘 REGISTERED 다. */
const cancelTarget = (documentState: DocumentStateService, action: string): string =>
  documentState.assertTransition('inventory.inventory_adjustment.status_code', action, 'REGISTERED').to;

