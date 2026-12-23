-- 읽기만. 피킹 중 LOT 재고 창고 불일치 확인 (2026-12-23)
\echo '== 1. 진행 중 피킹 지시 (POSTED · CANCELLED 아닌 것)'
SELECT p.picking_order_id, p.picking_order_no, p.status_code, p.whole_lot, p.source_document_type_code, p.source_document_id,
       w.plant_id, w.warehouse_code, w.warehouse_name, w.warehouse_type_code, p.created_at
  FROM logistics.picking_order p JOIN mdm.warehouse w ON w.warehouse_id=p.warehouse_id
 WHERE p.status_code NOT IN ('POSTED','CANCELLED','COMPLETED') ORDER BY p.picking_order_id;
\echo '== 2. 그 피킹의 줄'
SELECT p.picking_order_no, pl.line_no, i.item_code, pl.lot_id, l.lot_no, lo.location_code, lw.warehouse_code loc_wh, pl.planned_qty, pl.picked_qty, pl.status_code
  FROM logistics.picking_line pl JOIN logistics.picking_order p ON p.picking_order_id=pl.picking_order_id JOIN mdm.item i ON i.item_id=pl.item_id
  LEFT JOIN trace.lot l ON l.lot_id=pl.lot_id LEFT JOIN mdm.location lo ON lo.location_id=pl.location_id LEFT JOIN mdm.warehouse lw ON lw.warehouse_id=lo.warehouse_id
 WHERE p.status_code NOT IN ('POSTED','CANCELLED','COMPLETED') ORDER BY 1,2;
\echo '== 3. 그 피킹의 출고 요청'
SELECT m.issue_request_no, m.status_code, m.request_type_code, sw.warehouse_code src_wh, dl.location_code dest_loc, dw.warehouse_code dest_wh
  FROM logistics.material_issue_request m LEFT JOIN mdm.warehouse sw ON sw.warehouse_id=m.source_warehouse_id
  LEFT JOIN mdm.location dl ON dl.location_id=m.destination_location_id LEFT JOIN mdm.warehouse dw ON dw.warehouse_id=dl.warehouse_id
 WHERE m.material_issue_request_id IN (SELECT source_document_id FROM logistics.picking_order WHERE source_document_type_code='MATERIAL_ISSUE_REQUEST' AND status_code NOT IN ('POSTED','CANCELLED','COMPLETED'));
\echo '== 4. 오늘(KST) 입고'
SELECT g.goods_receipt_no, g.receipt_type_code, g.status_code, g.plant_id, gw.warehouse_code hdr_wh, gw.warehouse_name hdr_wh_name, i.item_code, l.lot_no, gl.receipt_qty,
       lo.location_code dest_loc, lw.warehouse_code dest_wh, lw.warehouse_name dest_wh_name, gl.quality_status_code, gl.inventory_status_code, g.created_at
  FROM logistics.goods_receipt g JOIN logistics.goods_receipt_line gl ON gl.goods_receipt_id=g.goods_receipt_id JOIN mdm.warehouse gw ON gw.warehouse_id=g.warehouse_id
  JOIN mdm.item i ON i.item_id=gl.item_id LEFT JOIN trace.lot l ON l.lot_id=gl.lot_id
  LEFT JOIN mdm.location lo ON lo.location_id=gl.destination_location_id LEFT JOIN mdm.warehouse lw ON lw.warehouse_id=lo.warehouse_id
 WHERE g.created_at >= '2026-12-22 15:00+00' ORDER BY g.goods_receipt_id, gl.line_no;
\echo '== 5. 오늘 입고 LOT 의 재고 잔액'
SELECT l.lot_no, w.warehouse_code, w.warehouse_name, lo.location_code, b.on_hand_qty, b.reserved_qty, b.picked_qty, b.available_qty, b.quality_status_code, b.inventory_status_code
  FROM inventory.inventory_balance b JOIN trace.lot l ON l.lot_id=b.lot_id JOIN mdm.warehouse w ON w.warehouse_id=b.warehouse_id JOIN mdm.location lo ON lo.location_id=b.location_id
 WHERE b.lot_id IN (SELECT gl.lot_id FROM logistics.goods_receipt_line gl JOIN logistics.goods_receipt g ON g.goods_receipt_id=gl.goods_receipt_id WHERE g.created_at >= '2026-12-22 15:00+00')
 ORDER BY 1,2;
\echo '== 6. 창고 목록 (공장 3)'
SELECT warehouse_id, warehouse_code, warehouse_name, warehouse_type_code FROM mdm.warehouse WHERE plant_id=3 ORDER BY 1;
