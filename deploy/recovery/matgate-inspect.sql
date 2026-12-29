\pset pager off
\echo == PK-20261229-0004 요청 줄과 피킹 줄
SELECT po.picking_order_no, po.status_code, po.source_document_type_code, po.source_document_id, po.whole_lot, po.item_level, po.updated_at AT TIME ZONE 'Asia/Ho_Chi_Minh' AS upd
FROM logistics.picking_order po WHERE po.picking_order_no = 'PK-20261229-0004';
SELECT pl.picking_line_id, pl.line_no, pl.material_issue_request_line_id AS mirl, pl.recommended, l.lot_no, pl.planned_qty, pl.picked_qty, pl.status_code,
       (SELECT sum(b.on_hand_qty) FROM inventory.inventory_balance b WHERE b.lot_id = l.lot_id) AS on_hand,
       (SELECT sum(b.available_qty) FROM inventory.inventory_balance b WHERE b.lot_id = l.lot_id) AS avail,
       pl.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh' AS created, pl.updated_at AT TIME ZONE 'Asia/Ho_Chi_Minh' AS upd
FROM logistics.picking_line pl JOIN logistics.picking_order po ON po.picking_order_id = pl.picking_order_id JOIN trace.lot l ON l.lot_id = pl.lot_id
WHERE po.picking_order_no = 'PK-20261229-0004' ORDER BY pl.line_no;
SELECT r.material_issue_request_no, r.status_code, rl.material_issue_request_line_id, rl.requested_qty, rl.issued_qty, rl.package_qty, rl.cart_load_qty
FROM logistics.material_issue_request_line rl JOIN logistics.material_issue_request r ON r.material_issue_request_id = rl.material_issue_request_id
WHERE rl.material_issue_request_line_id IN (SELECT pl.material_issue_request_line_id FROM logistics.picking_line pl JOIN logistics.picking_order po ON po.picking_order_id = pl.picking_order_id WHERE po.picking_order_no = 'PK-20261229-0004');
