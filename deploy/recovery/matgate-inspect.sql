\pset format unaligned
\echo == REQUEST_LINES
SELECT wo.work_order_no, i.item_code, mir.status_code, mirl.requested_qty, mirl.issued_qty, mirl.required_qty
  FROM logistics.material_issue_request mir
  JOIN logistics.material_issue_request_line mirl ON mirl.material_issue_request_id = mir.material_issue_request_id
  JOIN production.work_order wo ON wo.work_order_id = mir.work_order_id
  JOIN mdm.item p ON p.item_id = wo.item_id JOIN mdm.item i ON i.item_id = mirl.item_id
 WHERE p.item_code = 'AD9001-00041' AND wo.work_order_no = 'WO-20261224-0001' ORDER BY 1,2;
\echo == CONSUMPTION
SELECT wo.work_order_no, i.item_code, l.lot_no, SUM(mc.input_qty) input_qty, COUNT(*) n, bool_or(mc.corrects_consumption_id IS NOT NULL) corr
  FROM production.material_consumption mc
  JOIN production.work_order wo ON wo.work_order_id = mc.work_order_id
  JOIN mdm.item p ON p.item_id = wo.item_id
  JOIN trace.lot l ON l.lot_id = mc.lot_id JOIN mdm.item i ON i.item_id = l.item_id
 WHERE p.item_code = 'AD9001-00041' AND wo.work_order_no = 'WO-20261224-0001'
 GROUP BY 1,2,3 ORDER BY 1,2,3;
\echo == ADJUST
SELECT wo.work_order_no, i.item_code, l.lot_no, a.kind_code, a.qty
  FROM production.work_order_close_adjustment a
  JOIN production.work_order wo ON wo.work_order_id = a.work_order_id
  JOIN mdm.item p ON p.item_id = wo.item_id
  JOIN trace.lot l ON l.lot_id = a.lot_id JOIN mdm.item i ON i.item_id = l.item_id
 WHERE p.item_code = 'AD9001-00041' AND wo.work_order_no = 'WO-20261224-0001' AND a.cancelled_at IS NULL ORDER BY 1,2,3;
\echo == BOM_INPUT_ROWS
SELECT i.item_code, mc.input_qty, mc.entered_qty, mc.actual_consumed_qty, mc.uom_id, mc.occurred_at, mc.corrects_consumption_id
  FROM production.material_consumption mc JOIN trace.lot l ON l.lot_id = mc.lot_id JOIN mdm.item i ON i.item_id = l.item_id
  JOIN production.work_order wo ON wo.work_order_id = mc.work_order_id
 WHERE wo.work_order_no = 'WO-20261224-0001' ORDER BY mc.occurred_at;
