\pset format unaligned
\echo == RESULTS
SELECT pr.production_result_id, pr.status_code, pr.good_qty, pr.defect_qty, pr.created_at, pr.updated_at
  FROM production.production_result pr JOIN production.work_order wo ON wo.work_order_id = pr.work_order_id
 WHERE wo.work_order_no = 'WO-20261224-0001' ORDER BY pr.production_result_id;
\echo == WO
SELECT work_order_no, status_code, order_qty, updated_at FROM production.work_order WHERE work_order_no = 'WO-20261224-0001';
\echo == CONSUMPTION
SELECT mc.material_consumption_id, l.lot_no, mc.input_qty, mc.corrects_consumption_id, mc.occurred_at
  FROM production.material_consumption mc JOIN production.work_order wo ON wo.work_order_id = mc.work_order_id
  JOIN trace.lot l ON l.lot_id = mc.lot_id
 WHERE wo.work_order_no = 'WO-20261224-0001' ORDER BY 1;
