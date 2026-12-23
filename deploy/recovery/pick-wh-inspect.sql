-- 읽기만. AD0509-00058 피킹 안 되는 원인 (2026-12-23)
\echo '== 1. 품목 LOT 별 재고'
SELECT l.lot_id, l.lot_no, l.status_code, l.source_type_code, l.manufactured_at, l.expiry_date, l.created_at, w.warehouse_code, lo.location_code,
       b.on_hand_qty, b.reserved_qty, b.picked_qty, b.blocked_qty, b.available_qty, b.quality_status_code, b.inventory_status_code
  FROM trace.lot l JOIN mdm.item i ON i.item_id=l.item_id
  LEFT JOIN inventory.inventory_balance b ON b.lot_id=l.lot_id AND b.on_hand_qty<>0
  LEFT JOIN mdm.warehouse w ON w.warehouse_id=b.warehouse_id LEFT JOIN mdm.location lo ON lo.location_id=b.location_id
 WHERE i.item_code='AD0509-00058' ORDER BY w.warehouse_code NULLS LAST, l.created_at;
\echo '== 2. 이 품목이 있는 진행 중 출고 요청'
SELECT m.issue_request_no, m.status_code, m.request_type_code, m.whole_lot, sw.warehouse_code src_wh, dw.warehouse_code dest_wh, ml.requested_qty, ml.issued_qty, ml.shortage_qty, m.created_at
  FROM logistics.material_issue_request_line ml JOIN logistics.material_issue_request m ON m.material_issue_request_id=ml.material_issue_request_id JOIN mdm.item i ON i.item_id=ml.item_id
  LEFT JOIN mdm.warehouse sw ON sw.warehouse_id=m.source_warehouse_id LEFT JOIN mdm.location dl ON dl.location_id=m.destination_location_id LEFT JOIN mdm.warehouse dw ON dw.warehouse_id=dl.warehouse_id
 WHERE i.item_code='AD0509-00058' AND m.created_at >= '2026-12-22 15:00+00' ORDER BY m.created_at;
\echo '== 3. 오늘 피킹 지시와 이 품목 줄'
SELECT p.picking_order_no, p.status_code, p.whole_lot, w.warehouse_code, m.issue_request_no, pl.line_no, l.lot_no, lo.location_code, pl.planned_qty, pl.picked_qty, pl.status_code line_st, pl.recommended
  FROM logistics.picking_order p JOIN mdm.warehouse w ON w.warehouse_id=p.warehouse_id
  LEFT JOIN logistics.material_issue_request m ON p.source_document_type_code='MATERIAL_ISSUE_REQUEST' AND m.material_issue_request_id=p.source_document_id
  LEFT JOIN logistics.picking_line pl ON pl.picking_order_id=p.picking_order_id AND pl.item_id=(SELECT item_id FROM mdm.item WHERE item_code='AD0509-00058')
  LEFT JOIN trace.lot l ON l.lot_id=pl.lot_id LEFT JOIN mdm.location lo ON lo.location_id=pl.location_id
 WHERE p.created_at >= '2026-12-22 15:00+00' ORDER BY p.picking_order_id, pl.line_no;
\echo '== 4. 예약'
SELECT v.reservation_no, v.status_code, v.source_document_type_code, v.source_document_id, l.lot_no, w.warehouse_code, v.reserved_qty, v.released_qty, v.consumed_qty
  FROM inventory.inventory_reservation v JOIN mdm.item i ON i.item_id=v.item_id LEFT JOIN trace.lot l ON l.lot_id=v.lot_id LEFT JOIN mdm.warehouse w ON w.warehouse_id=v.warehouse_id
 WHERE i.item_code='AD0509-00058' AND v.reserved_qty - v.released_qty - v.consumed_qty > 0;
