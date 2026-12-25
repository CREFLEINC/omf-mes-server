\pset format unaligned
\echo == SHOPFLOOR
SELECT w.warehouse_name, sw.warehouse_name issued_from, sr.status_code, gi.goods_issue_no, mir.request_type_code, COUNT(*) n,
       MIN(sr.shopfloor_receipt_no) first_no, MAX(sr.shopfloor_receipt_no) last_no
  FROM logistics.putaway_task t
  JOIN logistics.shopfloor_receipt_line sl ON sl.shopfloor_receipt_line_id = t.shopfloor_receipt_line_id
  JOIN logistics.shopfloor_receipt sr ON sr.shopfloor_receipt_id = sl.shopfloor_receipt_id
  JOIN mdm.location dl ON dl.location_id = sr.destination_location_id JOIN mdm.warehouse w ON w.warehouse_id = dl.warehouse_id
  LEFT JOIN logistics.goods_issue gi ON gi.goods_issue_id = sr.goods_issue_id
  LEFT JOIN logistics.goods_issue_line gil ON gil.goods_issue_line_id = sl.goods_issue_line_id
  LEFT JOIN logistics.picking_line pl ON pl.picking_line_id = gil.picking_line_id
  LEFT JOIN logistics.material_issue_request_line mirl ON mirl.material_issue_request_line_id = pl.material_issue_request_line_id
  LEFT JOIN logistics.material_issue_request mir ON mir.material_issue_request_id = mirl.material_issue_request_id
  LEFT JOIN mdm.location sloc ON sloc.location_id = gil.from_location_id LEFT JOIN mdm.warehouse sw ON sw.warehouse_id = sloc.warehouse_id
 WHERE t.status_code = 'PENDING' GROUP BY 1,2,3,4,5 ORDER BY 1;
\echo == ODD_TASK (출처 없는 지시)
SELECT t.putaway_task_no, i.item_code, l.lot_no, t.task_qty, fl.location_code, t.goods_receipt_line_id, t.shopfloor_receipt_line_id, t.reason_code, t.remarks, t.created_at
  FROM logistics.putaway_task t JOIN mdm.item i ON i.item_id = t.item_id JOIN trace.lot l ON l.lot_id = t.lot_id
  LEFT JOIN mdm.location fl ON fl.location_id = t.from_location_id
 WHERE t.status_code = 'PENDING' AND t.goods_receipt_line_id IS NULL AND t.shopfloor_receipt_line_id IS NULL;
