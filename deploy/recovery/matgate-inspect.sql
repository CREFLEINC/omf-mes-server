\pset format unaligned
\echo == WOS
SELECT wo.work_order_id, wo.work_order_no, wo.status_code, wo.order_qty, ro.material_input_managed scan, wo.consumption_reconcile, wo.updated_at,
       (SELECT SUM(pr.good_qty) FROM production.production_result pr WHERE pr.work_order_id = wo.work_order_id AND pr.status_code <> 'CANCELLED') good
  FROM production.work_order wo JOIN mdm.item i ON i.item_id = wo.item_id
  JOIN planning.routing_operation ro ON ro.routing_operation_id = wo.routing_operation_id
 WHERE i.item_code = 'AD9001-00041' ORDER BY wo.updated_at DESC LIMIT 10;
\echo == RESULT_STATUS
SELECT wo.work_order_no, pr.status_code, SUM(pr.good_qty) good, SUM(pr.defect_qty) defect, COUNT(*) n
  FROM production.production_result pr JOIN production.work_order wo ON wo.work_order_id = pr.work_order_id
  JOIN mdm.item i ON i.item_id = wo.item_id
 WHERE i.item_code = 'AD9001-00041' AND wo.updated_at > now() - interval '3 days' GROUP BY 1,2;
\echo == ISSUED_LOTS
SELECT wo.work_order_no, i.item_code, l.lot_no, SUM(gil.issue_qty) issued, gi.status_code
  FROM logistics.goods_issue_line gil
  JOIN logistics.goods_issue gi ON gi.goods_issue_id = gil.goods_issue_id
  JOIN logistics.picking_line pl ON pl.picking_line_id = gil.picking_line_id
  JOIN logistics.material_issue_request_line mirl ON mirl.material_issue_request_line_id = pl.material_issue_request_line_id
  JOIN logistics.material_issue_request mir ON mir.material_issue_request_id = mirl.material_issue_request_id
  JOIN production.work_order wo ON wo.work_order_id = mir.work_order_id
  JOIN mdm.item p ON p.item_id = wo.item_id
  JOIN trace.lot l ON l.lot_id = gil.lot_id JOIN mdm.item i ON i.item_id = gil.item_id
 WHERE p.item_code = 'AD9001-00041' AND wo.updated_at > now() - interval '3 days' AND gi.cancelled_at IS NULL
 GROUP BY 1,2,3,5 ORDER BY 1,2,3;
\echo == REQUEST_LINES
SELECT wo.work_order_no, i.item_code, mir.status_code, mirl.status_code line_status, mirl.requested_qty, mirl.issued_qty, mirl.required_qty
  FROM logistics.material_issue_request mir
  JOIN logistics.material_issue_request_line mirl ON mirl.material_issue_request_id = mir.material_issue_request_id
  JOIN production.work_order wo ON wo.work_order_id = mir.work_order_id
  JOIN mdm.item p ON p.item_id = wo.item_id JOIN mdm.item i ON i.item_id = mirl.item_id
 WHERE p.item_code = 'AD9001-00041' AND wo.updated_at > now() - interval '3 days' ORDER BY 1,2;
\echo == CONSUMPTION
SELECT wo.work_order_no, i.item_code, l.lot_no, SUM(mc.input_qty) input_qty, COUNT(*) n, bool_or(mc.corrects_consumption_id IS NOT NULL) corr
  FROM production.material_consumption mc
  JOIN production.work_order wo ON wo.work_order_id = mc.work_order_id
  JOIN mdm.item p ON p.item_id = wo.item_id
  JOIN trace.lot l ON l.lot_id = mc.lot_id JOIN mdm.item i ON i.item_id = l.item_id
 WHERE p.item_code = 'AD9001-00041' AND wo.updated_at > now() - interval '3 days'
 GROUP BY 1,2,3 ORDER BY 1,2,3;
\echo == ADJUST
SELECT wo.work_order_no, i.item_code, l.lot_no, a.kind_code, a.qty
  FROM production.work_order_close_adjustment a
  JOIN production.work_order wo ON wo.work_order_id = a.work_order_id
  JOIN mdm.item p ON p.item_id = wo.item_id
  JOIN trace.lot l ON l.lot_id = a.lot_id JOIN mdm.item i ON i.item_id = l.item_id
 WHERE p.item_code = 'AD9001-00041' AND wo.updated_at > now() - interval '3 days' AND a.cancelled_at IS NULL ORDER BY 1,2,3;
