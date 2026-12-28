\echo '== WH22 재고 LOT 출처와 라벨 발행 횟수'
SELECT i.item_code, l.lot_no, l.lot_type_code, l.source_type_code, l.status_code, b.available_qty,
       (SELECT count(*) FROM trace.document_issue_log d WHERE d.lot_id = l.lot_id) AS label_cnt
  FROM inventory.inventory_balance b
  JOIN mdm.warehouse w ON w.warehouse_id = b.warehouse_id
  JOIN trace.lot l ON l.lot_id = b.lot_id
  JOIN mdm.item i ON i.item_id = l.item_id
 WHERE w.warehouse_code = 'WH22' AND b.available_qty > 0
 ORDER BY 1, 2;
