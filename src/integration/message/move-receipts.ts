import { Prisma } from '@prisma/client';

import { PrismaService } from '../../prisma/prisma.service';

/** 계약 `MoveReceipt` — 이동 하루 합산 메시지에 든 수령 한 줄(사용자 결정 2026-12-21). */
export interface MoveReceipt {
  documentTypeCode: 'SHOPFLOOR_RECEIPT' | 'STOCK_TRANSFER';
  documentId: number;
  documentNo: string;
  sourceDocumentNo: string;
  businessDate: string;
  receivedAt: string;
  itemCode: string;
  itemName: string | null;
  qty: number;
  uomCode: string | null;
  isCancellation: boolean;
}

interface Row {
  document_type_code: MoveReceipt['documentTypeCode'];
  document_id: bigint;
  document_no: string;
  source_document_no: string;
  business_date: Date;
  received_at: Date;
  item_code: string;
  item_name: string | null;
  qty: Prisma.Decimal;
  uom_code: string | null;
  is_cancellation: boolean;
}

/**
 * 하루 합산 한 회차에 묶인 원장 줄을 수령 전표로 푼다. 묶인 줄은 수령 · 도착 줄이거나 그 되돌림 줄이다(`move-day-close.ts`) —
 * 되돌림 줄은 원 줄(같은 줄 번호)의 전표를 취소로 보인다. 수량 · 업무일 · 받은 일시는 원 수령의 것이다.
 */
export async function moveReceipts(prisma: PrismaService, moveDayId: bigint): Promise<MoveReceipt[]> {
  const rows = await prisma.$queryRaw<Row[]>`
    WITH bound AS (
      SELECT COALESCE(ol.inventory_transaction_line_id, l.inventory_transaction_line_id) AS line_id,
             ol.inventory_transaction_line_id IS NOT NULL AS is_cancellation
        FROM integration.erp_move_day_line d
        JOIN inventory.inventory_transaction_line l ON l.inventory_transaction_line_id = d.inventory_transaction_line_id
        JOIN inventory.inventory_transaction t
          ON t.inventory_transaction_id = l.inventory_transaction_id AND t.business_date = l.business_date
        LEFT JOIN inventory.inventory_transaction_line ol
          ON ol.inventory_transaction_id = t.reversal_of_transaction_id AND ol.business_date = t.reversal_of_business_date
         AND ol.line_no = l.line_no
       WHERE d.erp_move_day_id = ${moveDayId}
    ), received AS (
      SELECT 'SHOPFLOOR_RECEIPT' AS document_type_code, sr.shopfloor_receipt_id AS document_id, sr.shopfloor_receipt_no AS document_no,
             gi.goods_issue_no AS source_document_no, b.line_id, b.is_cancellation
        FROM bound b
        JOIN logistics.shopfloor_receipt_line srl ON srl.inventory_transaction_line_id = b.line_id
        JOIN logistics.shopfloor_receipt sr ON sr.shopfloor_receipt_id = srl.shopfloor_receipt_id
        JOIN logistics.goods_issue gi ON gi.goods_issue_id = sr.goods_issue_id
      UNION ALL
      SELECT 'STOCK_TRANSFER', st.stock_transfer_id, st.stock_transfer_no, st.stock_transfer_no, b.line_id, b.is_cancellation
        FROM bound b
        JOIN logistics.stock_transfer_line stl ON stl.receipt_transaction_line_id = b.line_id
        JOIN logistics.stock_transfer st ON st.stock_transfer_id = stl.stock_transfer_id
    )
    SELECT r.document_type_code, r.document_id, r.document_no, r.source_document_no, l.business_date, t.occurred_at AS received_at,
           i.item_code, i.item_name, l.qty, u.uom_code, r.is_cancellation
      FROM received r
      JOIN inventory.inventory_transaction_line l ON l.inventory_transaction_line_id = r.line_id
      JOIN inventory.inventory_transaction t ON t.inventory_transaction_id = l.inventory_transaction_id AND t.business_date = l.business_date
      JOIN mdm.item i ON i.item_id = l.item_id
      LEFT JOIN mdm.uom u ON u.uom_id = i.base_uom_id
     ORDER BY l.business_date, t.occurred_at, r.document_no, i.item_code, r.is_cancellation`;
  return rows.map((row) => ({
    documentTypeCode: row.document_type_code,
    documentId: Number(row.document_id),
    documentNo: row.document_no,
    sourceDocumentNo: row.source_document_no,
    businessDate: row.business_date.toISOString().slice(0, 10),
    receivedAt: row.received_at.toISOString(),
    itemCode: row.item_code,
    itemName: row.item_name,
    qty: Number(row.qty),
    uomCode: row.uom_code,
    isCancellation: row.is_cancellation,
  }));
}
