\pset format unaligned
\echo == TASK_SOURCE
SELECT w.warehouse_code, w.warehouse_name, w.warehouse_type_code, gr.receipt_type_code, gr.source_document_type_code,
       (t.shopfloor_receipt_line_id IS NOT NULL) shopfloor, COUNT(*) n, MIN(gr.goods_receipt_no) first_no, MAX(gr.goods_receipt_no) last_no
  FROM logistics.putaway_task t
  LEFT JOIN logistics.goods_receipt_line gl ON gl.goods_receipt_line_id = t.goods_receipt_line_id
  LEFT JOIN logistics.goods_receipt gr ON gr.goods_receipt_id = gl.goods_receipt_id
  LEFT JOIN mdm.warehouse w ON w.warehouse_id = gr.warehouse_id
 WHERE t.status_code = 'PENDING' GROUP BY 1,2,3,4,5,6 ORDER BY 1;
\echo == ISSUE_SOURCE (같은 LOT 이 어디서 나왔나)
SELECT gi.status_code, sw.warehouse_name from_wh, COUNT(DISTINCT t.lot_id) lots
  FROM logistics.putaway_task t
  JOIN logistics.goods_issue_line gil ON gil.lot_id = t.lot_id
  JOIN logistics.goods_issue gi ON gi.goods_issue_id = gil.goods_issue_id
  LEFT JOIN mdm.warehouse sw ON sw.warehouse_id = gi.warehouse_id
 WHERE t.status_code = 'PENDING' GROUP BY 1,2;
