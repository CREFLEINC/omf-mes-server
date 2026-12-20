import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, ErrorItem, field } from '../../common/errors';
import { PRODUCT_SPLIT_SOURCES, WORK_ORDER_LOT_SOURCE, liveAllocatedQty } from '../../core/lot';

const PRODUCT_RECEIPT = 'PRODUCT';
const CANCELLED = 'CANCELLED';

interface ReceiptLines {
  receiptTypeCode: string;
  lines: readonly { lotId: number; receiptQty: number }[];
}

/**
 * 생산 LOT 의 제품 입고는 만든 만큼까지다(사용자 결정 2026-12-20) — LOT 에 담긴 양품에서 이미 입고한 양을 뺀 만큼.
 * 재공 W/O 의 LOT 은 재공 잔액이 상한이라 여기서 보지 않는다(`in-process-source.ts`). 나눈 LOT 은 있던 재고를 떼어 낸 것이라 입고하지 않는다.
 * ⛔ 전기 트랜잭션 안에서 부른다 — LOT 을 잠근 채 세어 동시에 온 두 입고가 같은 남은 양을 쓰지 못한다.
 */
export async function assertProducedQtyWithin(tx: Prisma.TransactionClient, input: ReceiptLines): Promise<void> {
  if (input.receiptTypeCode !== PRODUCT_RECEIPT) return;
  const lots = await tx.$queryRaw<{ lot_id: bigint; source_type_code: string }[]>`
    SELECT l.lot_id, l.source_type_code
      FROM trace.lot l
      LEFT JOIN production.work_order w ON l.source_type_code = ${WORK_ORDER_LOT_SOURCE} AND w.work_order_id = l.source_id
     WHERE l.lot_id = ANY(${[...new Set(input.lines.map((line) => BigInt(line.lotId)))]}::bigint[])
       AND (l.source_type_code = ANY(${[...PRODUCT_SPLIT_SOURCES]}::text[])
            OR (l.source_type_code = ${WORK_ORDER_LOT_SOURCE} AND w.in_process_location_id IS NULL))
     ORDER BY l.lot_id
       FOR NO KEY UPDATE OF l`;
  if (lots.length === 0) return;
  const sourceOf = new Map(lots.map((lot) => [lot.lot_id, lot.source_type_code]));
  const producedLots = lots.filter((lot) => lot.source_type_code === WORK_ORDER_LOT_SOURCE).map((lot) => lot.lot_id);
  const [produced, receipts] = await Promise.all([
    liveAllocatedQty(tx, producedLots),
    tx.goods_receipt_line.groupBy({
      by: ['lot_id'],
      // 취소를 요청만 한 입고는 재고가 아직 서 있다 — 취소가 끝나야 빠진다.
      where: { lot_id: { in: producedLots }, goods_receipt: { receipt_type_code: PRODUCT_RECEIPT, status_code: { not: CANCELLED } } },
      _sum: { receipt_qty: true },
    }),
  ]);
  const receivedOf = new Map(receipts.map((row) => [row.lot_id, row._sum.receipt_qty]));
  const errors: ErrorItem[] = [];
  const taken = new Map<bigint, Prisma.Decimal>();
  for (const [index, line] of input.lines.entries()) {
    const lotId = BigInt(line.lotId);
    const source = sourceOf.get(lotId);
    if (source === undefined) continue;
    if (source !== WORK_ORDER_LOT_SOURCE) {
      errors.push(field(`lines[${index}].lotId`, ERROR_CODE.INVALID, '나눈 LOT 은 이미 재고에 있어 제품 입고할 수 없습니다.'));
      continue;
    }
    const good = produced.get(lotId) ?? new Prisma.Decimal(0);
    const received = new Prisma.Decimal(receivedOf.get(lotId) ?? 0);
    const total = (taken.get(lotId) ?? new Prisma.Decimal(0)).plus(line.receiptQty);
    taken.set(lotId, total);
    const left = Prisma.Decimal.max(good.minus(received), 0);
    if (total.lessThanOrEqualTo(left)) continue;
    errors.push(field(`lines[${index}].receiptQty`, ERROR_CODE.INVALID,
      `이 LOT 은 ${left.toString()} 까지 입고할 수 있습니다(양품 ${good.toString()} · 이미 입고 ${received.toString()}).`));
  }
  if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
}
