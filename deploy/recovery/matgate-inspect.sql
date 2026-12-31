WITH tx AS (
 SELECT inventory_transaction_id,business_date FROM inventory.inventory_transaction
 WHERE transaction_type_code IN ('IN_PROCESS_INPUT','PRODUCTION_OUTPUT','MATERIAL_RETURN','SHOPFLOOR_RECEIPT','CLOSE_FILL','CLOSE_PRODUCTION_LOT_RETURN')
  OR (transaction_type_code='GOODS_ISSUE' AND source_document_id IN (SELECT goods_issue_id FROM logistics.goods_issue WHERE issue_type_code='PRODUCTION'))
  OR (transaction_type_code='LOT_SPLIT' AND source_document_type_code IN ('PICKING_LINE','GOODS_ISSUE_SPLIT'))),
tl AS (SELECT l.source_type_code, t.transaction_type_code, t.source_document_type_code, t.business_date, t.source_document_id, tl.lot_id
 FROM inventory.inventory_transaction t JOIN inventory.inventory_transaction_line tl USING(inventory_transaction_id,business_date)
 JOIN trace.lot l ON l.lot_id=tl.lot_id
 WHERE l.source_type_code IN ('WORK_ORDER','PRODUCTION_RESULT','PICKING_SPLIT','GOODS_ISSUE_SPLIT','PRODUCT_LOT_SPLIT','REWORK_SPLIT')
   AND (t.inventory_transaction_id,t.business_date) NOT IN (SELECT * FROM tx))
SELECT source_type_code, transaction_type_code, source_document_type_code, count(*), count(DISTINCT lot_id) lots, min(business_date), max(business_date) FROM tl GROUP BY 1,2,3;
SELECT count(*) AS "완료 적치(생산 쪽)" FROM logistics.putaway_task WHERE (shopfloor_receipt_line_id IS NOT NULL OR material_return_line_id IS NOT NULL) AND inventory_transaction_line_id IS NOT NULL;
SELECT t.transaction_type_code, count(*) FROM inventory.inventory_transaction t WHERE t.transaction_type_code='GOODS_ISSUE' AND source_document_id NOT IN (SELECT goods_issue_id FROM logistics.goods_issue) GROUP BY 1;
SELECT st.stock_transfer_id, st.status_code, st.created_at::date, count(*) FROM logistics.stock_transfer st GROUP BY 1,2,3 ORDER BY 1;
