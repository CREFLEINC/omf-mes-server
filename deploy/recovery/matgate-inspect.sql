\pset format unaligned
\echo == WO
SELECT wo.work_order_id, wo.work_order_no, wo.status_code, wo.order_qty, ro.material_input_managed, wo.consumption_reconcile
  FROM production.work_order wo JOIN production.routing_operation ro ON ro.routing_operation_id = wo.routing_operation_id
 WHERE lower(wo.work_order_no) = lower('ad9001-00041');
\echo == RESULT
SELECT pr.status_code, SUM(pr.good_qty) good, SUM(pr.defect_qty) defect, COUNT(*) n
  FROM production.production_result pr JOIN production.work_order wo ON wo.work_order_id = pr.work_order_id
 WHERE lower(wo.work_order_no) = lower('ad9001-00041') GROUP BY pr.status_code;
\echo == ISSUED_LOTS
SELECT i.item_code, l.lot_no, SUM(gil.issue_qty) issued, gi.status_code
  FROM logistics.goods_issue_line gil
  JOIN logistics.goods_issue gi ON gi.goods_issue_id = gil.goods_issue_id
  JOIN logistics.picking_line pl ON pl.picking_line_id = gil.picking_line_id
  JOIN logistics.material_issue_request_line mirl ON mirl.material_issue_request_line_id = pl.material_issue_request_line_id
  JOIN logistics.material_issue_request mir ON mir.material_issue_request_id = mirl.material_issue_request_id
  JOIN production.work_order wo ON wo.work_order_id = mir.work_order_id
  JOIN trace.lot l ON l.lot_id = gil.lot_id JOIN mdm.item i ON i.item_id = gil.item_id
 WHERE lower(wo.work_order_no) = lower('ad9001-00041') AND gi.cancelled_at IS NULL
 GROUP BY i.item_code, l.lot_no, gi.status_code ORDER BY 1,2;
\echo == REQUEST_LINES
SELECT i.item_code, mir.status_code req_status, mirl.requested_qty, mir.request_type_code
  FROM logistics.material_issue_request mir
  JOIN logistics.material_issue_request_line mirl ON mirl.material_issue_request_id = mir.material_issue_request_id
  JOIN production.work_order wo ON wo.work_order_id = mir.work_order_id
  JOIN mdm.item i ON i.item_id = mirl.item_id
 WHERE lower(wo.work_order_no) = lower('ad9001-00041') ORDER BY 1;
\echo == CONSUMPTION
SELECT i.item_code, l.lot_no, SUM(mc.input_qty) input_qty, COUNT(*) n, bool_or(mc.corrects_consumption_id IS NOT NULL) has_correction
  FROM production.material_consumption mc
  JOIN production.work_order wo ON wo.work_order_id = mc.work_order_id
  JOIN trace.lot l ON l.lot_id = mc.lot_id JOIN mdm.item i ON i.item_id = l.item_id
 WHERE lower(wo.work_order_no) = lower('ad9001-00041')
 GROUP BY i.item_code, l.lot_no ORDER BY 1,2;
\echo == ADJUST
SELECT i.item_code, l.lot_no, a.kind_code, a.qty
  FROM production.work_order_close_adjustment a
  JOIN production.work_order wo ON wo.work_order_id = a.work_order_id
  JOIN trace.lot l ON l.lot_id = a.lot_id JOIN mdm.item i ON i.item_id = l.item_id
 WHERE lower(wo.work_order_no) = lower('ad9001-00041') AND a.cancelled_at IS NULL ORDER BY 1,2;
