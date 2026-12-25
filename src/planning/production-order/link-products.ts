import { Prisma } from '@prisma/client';

import { STOCK_SEND_TARGET } from '../../core/inventory-posting';
import { WORK_ORDER_LOT_SOURCE, withProductSplitDescendants } from '../../core/lot';
import { IN_PROCESS_WAREHOUSE } from '../../core/material-issue/production-warehouse';
import { IF_MAT_MOVE, IF_OTHER_ISSUE, MES_LINK_SUFFIX, OutboxService, outboxMessageKey } from '../../core/outbox';

const GOODS_RECEIPT = 'GOODS_RECEIPT';
/** 재공창고에서 제품이 나가는 거래 — 폐기 · 출고, 창고 이동, 재고 조정. */
const LEAVING_TYPES = ['GOODS_ISSUE', 'STOCK_TRANSFER', 'INVENTORY_ADJUSTMENT'];

/**
 * ERP W/O 를 이은 뒤 생산입고가 나갈 W/O 의 제품 가운데, 연결 전에 창고에 넣었거나 재공창고에서 뺀 것의 송신을 넣는다 — 그때는 ERP 에
 * 없는 제품이라 넣지 않았거나 보낼 것 없이 끝났다. 창고가 같아 보낼 것이 없는지는 보낼 때 정한다(`produced-stock.ts`).
 */
export async function queueLinkedProducts(tx: Prisma.TransactionClient, outbox: OutboxService, workOrderIds: readonly bigint[]): Promise<void> {
  const lots = await tx.lot.findMany({
    where: { source_type_code: WORK_ORDER_LOT_SOURCE, source_id: { in: [...workOrderIds] } }, select: { lot_id: true },
  });
  const lotIds = await withProductSplitDescendants(tx, lots.map((lot) => lot.lot_id));
  // 반품 입고는 출하했던 제품이 돌아온 것이라 뺀다.
  const receipts = await tx.goods_receipt.findMany({
    where: { receipt_type_code: 'PRODUCT', goods_receipt_line: { some: { lot_id: { in: lotIds } } } }, select: { goods_receipt_id: true },
  });
  const ledgers = await tx.inventory_transaction.findMany({
    where: {
      reversal_of_transaction_id: null, reversed_by_transactions: { none: {} },
      OR: [
        { transaction_type_code: GOODS_RECEIPT, source_document_type_code: GOODS_RECEIPT, source_document_id: { in: receipts.map((row) => row.goods_receipt_id) } },
        {
          transaction_type_code: { in: LEAVING_TYPES },
          inventory_transaction_line: {
            some: { lot_id: { in: lotIds }, warehouse_inventory_transaction_line_from_warehouse_idTowarehouse: { warehouse_type_code: IN_PROCESS_WAREHOUSE } },
          },
        },
      ],
    },
    orderBy: { inventory_transaction_id: 'asc' },
    select: { inventory_transaction_id: true, business_date: true, inventory_transaction_line: { select: { to_warehouse_id: true } } },
  });
  for (const ledger of ledgers) {
    const interfaceCode = ledger.inventory_transaction_line.some((line) => line.to_warehouse_id !== null) ? IF_MAT_MOVE : IF_OTHER_ISSUE;
    const key = outboxMessageKey(interfaceCode, String(ledger.inventory_transaction_id));
    const queued = await tx.integration_message.findUnique({ where: { message_key: key }, select: { status_code: true } });
    // 아직 대기인 것은 차례가 오면 이은 ERP W/O 로 나간다.
    if (queued !== null && queued.status_code !== 'DONE') continue;
    await outbox.enqueue(tx, {
      interfaceCode, messageKey: queued === null ? key : key + MES_LINK_SUFFIX,
      targetTypeCode: STOCK_SEND_TARGET, targetId: ledger.inventory_transaction_id,
      payload: { businessDate: ledger.business_date.toISOString().slice(0, 10) },
    });
  }
}
