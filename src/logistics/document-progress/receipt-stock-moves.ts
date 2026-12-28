import { Prisma } from '@prisma/client';

/** 문서 하나와, 그 문서의 LOT 을 움직인 원장들. 없는 문서는 행이 없다. */
interface DocumentLedgers { document_id: bigint; transaction_ids: bigint[] }

/** 되돌려진 원장과 그 역행은 서로 상쇄돼 움직임이 아니다. */
const live = (alias: string): Prisma.Sql => Prisma.raw(`${alias}.reversal_of_transaction_id IS NULL AND NOT EXISTS (
  SELECT 1 FROM inventory.inventory_transaction reversal
   WHERE reversal.reversal_of_transaction_id = ${alias}.inventory_transaction_id AND reversal.reversal_of_business_date = ${alias}.business_date)`);

/**
 * 입고한 재고가 그 뒤에 움직인 원장(사용자 결정 2026-12-20) — 입고가 넣은 자리에서 그 LOT 을 건드린, 입고보다 늦은 원장이다.
 * 입고보다 앞선 원장(재공에 세운 생산 실적)과 같은 LOT 을 나눠 넣은 다른 입고는 이 입고의 재고를 쓴 것이 아니라 뺀다.
 * 살아 있는 입고 원장이 없으면 움직일 재고도 없어 행이 없다.
 */
export function ledgersAfterReceipts(tx: Prisma.TransactionClient, receiptIds: readonly bigint[]): Promise<DocumentLedgers[]> {
  return tx.$queryRaw<DocumentLedgers[]>`
    SELECT own.source_document_id AS document_id, array_agg(DISTINCT moved.inventory_transaction_id) AS transaction_ids
      FROM inventory.inventory_transaction own
      JOIN inventory.inventory_transaction_line put
        ON put.inventory_transaction_id = own.inventory_transaction_id AND put.business_date = own.business_date
      JOIN inventory.inventory_transaction_line line
        ON line.lot_id = put.lot_id
       AND ((line.from_warehouse_id = put.to_warehouse_id AND line.from_location_id = put.to_location_id)
         OR (line.to_warehouse_id = put.to_warehouse_id AND line.to_location_id = put.to_location_id))
      JOIN inventory.inventory_transaction moved
        ON moved.inventory_transaction_id = line.inventory_transaction_id AND moved.business_date = line.business_date
     WHERE own.source_document_type_code = 'GOODS_RECEIPT' AND own.source_document_id = ANY(${receiptIds}::bigint[]) AND ${live('own')}
       AND moved.inventory_transaction_id > own.inventory_transaction_id
       AND moved.source_document_type_code <> 'GOODS_RECEIPT' AND ${live('moved')}
     GROUP BY own.source_document_id`;
}

/** 입하는 넣은 자리가 없다 — 그 입하가 만든 LOT 을 건드린 원장 전부. */
export function ledgersOfLots(tx: Prisma.TransactionClient, lots: ReadonlyMap<bigint, readonly bigint[]>): Promise<DocumentLedgers[]> {
  const pairs = [...lots].flatMap(([documentId, lotIds]) => lotIds.map((lotId) => [documentId, lotId] as const));
  return tx.$queryRaw<DocumentLedgers[]>`
    SELECT own.document_id, array_agg(DISTINCT moved.inventory_transaction_id) AS transaction_ids
      FROM unnest(${pairs.map(([id]) => id)}::bigint[], ${pairs.map(([, lotId]) => lotId)}::bigint[]) AS own(document_id, lot_id)
      JOIN inventory.inventory_transaction_line line ON line.lot_id = own.lot_id
      JOIN inventory.inventory_transaction moved
        ON moved.inventory_transaction_id = line.inventory_transaction_id AND moved.business_date = line.business_date
     WHERE ${live('moved')}
     GROUP BY own.document_id`;
}
