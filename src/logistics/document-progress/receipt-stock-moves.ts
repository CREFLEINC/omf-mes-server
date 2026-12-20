import { Prisma } from '@prisma/client';

const GOODS_RECEIPT = 'GOODS_RECEIPT';

/** 되돌려진 원장과 그 역행은 서로 상쇄돼 움직임이 아니다. */
export const LIVE_LEDGER = { reversal_of_transaction_id: null, reversed_by_transactions: { none: {} } } satisfies Prisma.inventory_transactionWhereInput;

/**
 * 입고한 재고가 그 뒤에 움직인 원장(사용자 결정 2026-12-20) — 입고가 넣은 자리에서 그 LOT 을 건드린, 입고보다 늦은 원장이다.
 * 입고보다 앞선 원장(재공에 세운 생산 실적)과 같은 LOT 을 나눠 넣은 다른 입고는 이 입고의 재고를 쓴 것이 아니라 뺀다.
 * 살아 있는 입고 원장이 없으면 `null` — 움직일 재고가 없다.
 */
export async function movedAfterReceipt(tx: Prisma.TransactionClient, goodsReceiptId: bigint): Promise<Prisma.inventory_transactionWhereInput | null> {
  const own = await tx.inventory_transaction.findFirst({
    where: { ...LIVE_LEDGER, source_document_type_code: GOODS_RECEIPT, source_document_id: goodsReceiptId },
    select: {
      inventory_transaction_id: true,
      inventory_transaction_line: { select: { lot_id: true, to_warehouse_id: true, to_location_id: true } },
    },
  });
  if (own === null) return null;
  return {
    ...LIVE_LEDGER,
    inventory_transaction_id: { gt: own.inventory_transaction_id },
    source_document_type_code: { not: GOODS_RECEIPT },
    inventory_transaction_line: {
      some: {
        OR: own.inventory_transaction_line.flatMap(({ lot_id, to_warehouse_id, to_location_id }) => [
          { lot_id, from_warehouse_id: to_warehouse_id, from_location_id: to_location_id },
          { lot_id, to_warehouse_id, to_location_id },
        ]),
      },
    },
  };
}
