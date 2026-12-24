\pset pager off
\echo == 열린 일반(통째 아님) 피킹 지시와 출고 요청
SELECT po.picking_order_no, po.status_code AS po_status, po.created_at AT TIME ZONE 'Asia/Seoul' AS created_kst, w.warehouse_code AS from_wh, w.warehouse_type_code AS from_type,
       r.issue_request_no, r.request_type_code AS req_type, r.replenishment_origin_code AS repl, r.status_code AS req_status,
       dl.location_code AS dest_loc, dw.warehouse_code AS dest_wh, dw.warehouse_type_code AS dest_type, wo.work_order_no
FROM logistics.picking_order po JOIN mdm.warehouse w ON w.warehouse_id = po.warehouse_id
LEFT JOIN logistics.material_issue_request r ON po.source_document_type_code = 'MATERIAL_ISSUE_REQUEST' AND r.material_issue_request_id = po.source_document_id
LEFT JOIN mdm.location dl ON dl.location_id = r.destination_location_id LEFT JOIN mdm.warehouse dw ON dw.warehouse_id = dl.warehouse_id
LEFT JOIN production.work_order wo ON wo.work_order_id = r.work_order_id
WHERE po.whole_lot = false AND po.status_code NOT IN ('POSTED', 'CANCELLED', 'COMPLETED', 'CLOSED')
ORDER BY po.picking_order_id DESC LIMIT 20;

\echo == 그 지시들의 줄(배정 LOT · 위치)
SELECT po.picking_order_no, pl.line_no, i.item_code, l.lot_no, l.created_at AT TIME ZONE 'Asia/Seoul' AS lot_created_kst, loc.location_code, pl.planned_qty, pl.picked_qty, pl.status_code
FROM logistics.picking_line pl JOIN logistics.picking_order po ON po.picking_order_id = pl.picking_order_id
JOIN mdm.item i ON i.item_id = pl.item_id LEFT JOIN trace.lot l ON l.lot_id = pl.lot_id LEFT JOIN mdm.location loc ON loc.location_id = pl.location_id
WHERE po.whole_lot = false AND po.status_code NOT IN ('POSTED', 'CANCELLED', 'COMPLETED', 'CLOSED')
ORDER BY po.picking_order_id DESC, pl.line_no LIMIT 40;

\echo == 그 요청들의 요청 줄(품목 · 수량)
SELECT r.issue_request_no, i.item_code, rl.requested_qty
FROM logistics.material_issue_request_line rl JOIN logistics.material_issue_request r ON r.material_issue_request_id = rl.material_issue_request_id
JOIN mdm.item i ON i.item_id = rl.item_id
WHERE r.material_issue_request_id IN (SELECT source_document_id FROM logistics.picking_order WHERE whole_lot = false AND source_document_type_code = 'MATERIAL_ISSUE_REQUEST' AND status_code NOT IN ('POSTED', 'CANCELLED', 'COMPLETED', 'CLOSED'))
ORDER BY 1, 2;
