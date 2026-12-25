import { Prisma } from '@prisma/client';

import { inProcessQty, readInProcessRows } from '../inventory-posting/in-process-balance';
import { WORK_ORDER_LOT_SOURCE } from './lot-source';
import { liveAllocatedQty } from './result-allocation';

const PRODUCT_RECEIPT = 'PRODUCT';
const CANCELLED = 'CANCELLED';

/** LOT 마다 제품 입고한 양 — 취소를 요청만 한 입고는 재고가 아직 서 있어 센다. 취소가 끝나야 빠진다. 입고가 없으면 키가 없다. */
export async function productReceivedQty(
  db: Pick<Prisma.TransactionClient, 'goods_receipt_line'>,
  lotIds: readonly bigint[],
): Promise<Map<bigint, Prisma.Decimal>> {
  if (lotIds.length === 0) return new Map();
  const rows = await db.goods_receipt_line.groupBy({
    by: ['lot_id'],
    where: { lot_id: { in: [...lotIds] }, goods_receipt: { receipt_type_code: PRODUCT_RECEIPT, status_code: { not: CANCELLED } } },
    _sum: { receipt_qty: true },
  });
  return new Map(rows.map((row) => [row.lot_id, new Prisma.Decimal(row._sum.receipt_qty ?? 0)]));
}

export interface ProductReceivable {
  /** 제품 입고 한 줄로 넣을 수 있는 양. */
  receivableQty: Prisma.Decimal;
  /** 아직 제품 입고하지 않은 양 전부 — 재공 잔액이 품질 상태로 갈려 있으면 한 줄 상한보다 크다. OQC 검사 수량이 이것이다. */
  notReceivedQty: Prisma.Decimal;
  receivedQty: Prisma.Decimal;
}

/**
 * 지금 제품 입고 한 줄로 넣을 수 있는 양 — 입고 검사(`produced-qty-limit.ts`·`in-process-source.ts`)와 같은 셈이다.
 * 재공 W/O 의 생산 LOT 은 재공 잔액 첫 행만큼(입고 한 줄은 원장 줄 하나라 품질 상태로 갈린 행을 넘지 못한다), 그 밖의 W/O 생산 LOT 은
 * 양품 − 입고한 양이다. 생산 LOT 이 아니면 배분된 양품이 없어 0 이다. 수량만 본다 — 완료·보류·불량 창고는 입고 때 따로 막는다.
 */
export async function productReceivable(
  db: Pick<Prisma.TransactionClient, '$queryRaw' | 'goods_receipt_line'>,
  lotId: bigint,
): Promise<ProductReceivable> {
  const [[lot], received] = await Promise.all([
    db.$queryRaw<{ in_process: boolean }[]>`
      SELECT w.in_process_location_id IS NOT NULL AS in_process
        FROM trace.lot l
        JOIN production.work_order w ON l.source_type_code = ${WORK_ORDER_LOT_SOURCE} AND w.work_order_id = l.source_id
       WHERE l.lot_id = ${lotId}`,
    productReceivedQty(db, [lotId]),
  ]);
  const receivedQty = received.get(lotId) ?? new Prisma.Decimal(0);
  if (lot?.in_process === true) {
    const rows = (await readInProcessRows(db, [lotId])).get(lotId) ?? [];
    return { receivableQty: rows[0]?.availableQty ?? new Prisma.Decimal(0), notReceivedQty: inProcessQty(rows), receivedQty };
  }
  const good = (await liveAllocatedQty(db, [lotId])).get(lotId) ?? new Prisma.Decimal(0);
  const receivableQty = Prisma.Decimal.max(good.minus(receivedQty), 0);
  return { receivableQty, notReceivedQty: receivableQty, receivedQty };
}
