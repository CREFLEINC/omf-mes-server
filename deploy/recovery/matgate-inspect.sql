\pset format unaligned
SELECT mr.material_return_no, mr.status_code, mrl.return_qty, wo.work_order_no, mr.updated_at
  FROM production.material_return_line mrl JOIN production.material_return mr ON mr.material_return_id = mrl.material_return_id
  JOIN trace.lot l ON l.lot_id = mrl.lot_id LEFT JOIN production.work_order wo ON wo.work_order_id = mrl.work_order_id
 WHERE l.lot_no LIKE '%100090|0007-S12' ORDER BY mr.updated_at;
