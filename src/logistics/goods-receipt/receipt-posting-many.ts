import { Prisma } from '@prisma/client';

import { InventoryPostingService } from '../../core/inventory-posting';
import { GoodsReceiptCreate, POSTED, postingInputOf } from './receipt-posting';

type Tx = Prisma.TransactionClient;

export interface NumberedReceipt { receiptNo: string; input: GoodsReceiptCreate }

/**
 * 줄이 하나인 입고 여러 건을 적치 지시 없이 한 번에 전기한다 — 남기는 전표 · 줄 · 원장 · 잔액은 건마다 `postReceipt(…, null)` 한 것과
 * 같다. 구매 입하 LOT 만 받는다: 재공에서 꺼내는 생산 LOT(출발 끝 · 만든 양 상한)은 `postReceipt` 가 본다.
 * ⛔ 건마다 도는 질의를 넣지 않는다 — PDA 가 LOT 수백 개를 한 번에 적치한다(client 요청 2026-12-30).
 * 돌려주는 것은 입고 번호 → 입고 id 다.
 */
export async function postReceiptsWithoutTask(
  tx: Tx, posting: InventoryPostingService, receipts: readonly NumberedReceipt[], appUserId: number | undefined,
): Promise<Map<string, bigint>> {
  const by = appUserId === undefined ? null : BigInt(appUserId);
  const headers = await tx.$queryRaw<{ goods_receipt_id: bigint; goods_receipt_no: string }[]>`
    INSERT INTO logistics.goods_receipt (goods_receipt_no, receipt_type_code, plant_id, warehouse_id, receipt_datetime, status_code,
           source_document_type_code, source_document_id, putaway_worker_id, putaway_terminal_id, created_by)
    SELECT r.no, r.type, r.plant_id, r.warehouse_id, r.at, ${POSTED}, r.source_type, r.source_id, r.worker_id, r.terminal_id, ${by}::bigint
      FROM unnest(${receipts.map((row) => row.receiptNo)}::text[], ${receipts.map((row) => row.input.receiptTypeCode)}::text[],
                  ${receipts.map((row) => BigInt(row.input.plantId))}::bigint[], ${receipts.map((row) => BigInt(row.input.warehouseId))}::bigint[],
                  ${receipts.map((row) => new Date(row.input.receiptDatetime))}::timestamptz[],
                  ${receipts.map((row) => row.input.sourceDocumentTypeCode ?? null)}::text[], ${receipts.map((row) => idOf(row.input.sourceDocumentId))}::bigint[],
                  ${receipts.map((row) => row.input.putawayActor?.workerId ?? null)}::bigint[],
                  ${receipts.map((row) => row.input.putawayActor?.terminalId ?? null)}::bigint[])
        AS r(no, type, plant_id, warehouse_id, at, source_type, source_id, worker_id, terminal_id)
    RETURNING goods_receipt_id, goods_receipt_no`;
  const receiptIds = new Map(headers.map((row) => [row.goods_receipt_no, row.goods_receipt_id]));

  const posted = await posting.postMany(tx, receipts.map(({ receiptNo, input }) =>
    postingInputOf(input, receiptIds.get(receiptNo) as bigint, receiptNo, appUserId)));

  const lines = receipts.map((row) => row.input.lines[0]);
  // 원장 줄은 거래 id 로 먼저 추린다 — 영업일까지 이어 찾으면 통계가 낡았을 때 그날 원장 전체를 LOT 마다 훑는다.
  const transactionIds = posted.map((row) => row.inventoryTransactionId);
  const written = await tx.$executeRaw`
    WITH ledger AS MATERIALIZED (
      SELECT inventory_transaction_id, inventory_transaction_line_id FROM inventory.inventory_transaction_line
       WHERE inventory_transaction_id = ANY(${transactionIds}::bigint[])
    )
    INSERT INTO logistics.goods_receipt_line (goods_receipt_id, line_no, inbound_receipt_line_id, item_id, lot_id, receipt_qty, uom_id,
           quality_status_code, inventory_status_code, destination_location_id, putaway_mode_code, inventory_transaction_line_id, created_by)
    SELECT r.receipt_id, 1, r.inbound_line_id, r.item_id, r.lot_id, r.qty, r.uom_id, r.quality, r.inventory, r.location_id, r.mode,
           t.inventory_transaction_line_id, ${by}::bigint
      FROM unnest(${receipts.map((row) => receiptIds.get(row.receiptNo) as bigint)}::bigint[],
                  ${transactionIds}::bigint[],
                  ${lines.map((line) => idOf(line.inboundReceiptLineId))}::bigint[], ${lines.map((line) => BigInt(line.itemId))}::bigint[],
                  ${lines.map((line) => BigInt(line.lotId))}::bigint[], ${lines.map((line) => String(line.receiptQty))}::numeric[],
                  ${lines.map((line) => BigInt(line.uomId))}::bigint[], ${lines.map((line) => line.qualityStatusCode)}::text[],
                  ${lines.map((line) => line.inventoryStatusCode)}::text[], ${lines.map((line) => BigInt(line.destinationLocationId))}::bigint[],
                  ${lines.map((line) => line.putawayModeCode ?? null)}::text[])
        AS r(receipt_id, transaction_id, inbound_line_id, item_id, lot_id, qty, uom_id, quality, inventory, location_id, mode)
      JOIN ledger t ON t.inventory_transaction_id = r.transaction_id`;
  // 원장 줄과 짝이 안 맞으면 입고 줄이 조용히 빠진다 — 되돌린다.
  if (written !== receipts.length) throw new Error(`입고 줄 수가 입고 수와 다르다: ${String(written)} ≠ ${String(receipts.length)}`);
  return receiptIds;
}

function idOf(value: number | null | undefined): bigint | null {
  return value == null ? null : BigInt(value);
}
