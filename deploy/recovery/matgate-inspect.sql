SELECT l.source_type_code, w.warehouse_code, w.warehouse_type_code, count(DISTINCT b.lot_id) lots, sum(b.on_hand_qty) qty
FROM inventory.inventory_balance b JOIN trace.lot l ON l.lot_id=b.lot_id JOIN mdm.warehouse w ON w.warehouse_id=b.warehouse_id
WHERE b.on_hand_qty<>0 AND l.lot_id IN (
  SELECT tl.lot_id FROM inventory.inventory_transaction t JOIN inventory.inventory_transaction_line tl USING(inventory_transaction_id,business_date)
  WHERE t.business_date='2026-12-11' AND t.transaction_type_code IN ('GOODS_RECEIPT','STOCK_TRANSFER','GOODS_ISSUE'))
 AND l.source_type_code IN ('WORK_ORDER','GOODS_ISSUE_SPLIT')
GROUP BY 1,2,3 ORDER BY 1,2;
SELECT t.transaction_type_code, t.source_document_type_code, count(*) FROM inventory.inventory_transaction t
WHERE t.business_date='2026-12-11' GROUP BY 1,2 ORDER BY 1,2;
SELECT count(*) AS "12-11 W/O 남은 것" FROM production.work_order WHERE created_at::date <= '2026-12-11';
SELECT count(*) AS "12-11 GR 문서" FROM logistics.goods_receipt WHERE created_at::date='2026-12-11';
