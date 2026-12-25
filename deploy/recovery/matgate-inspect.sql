\pset format unaligned
SELECT wo.work_order_no, p.process_code, p.process_name, p.material_ready_required, ro.material_input_managed, wo.work_order_type_code, (pp.bom_id IS NOT NULL) has_bom, wo.created_at
  FROM production.work_order wo
  JOIN planning.routing_operation ro ON ro.routing_operation_id = wo.routing_operation_id
  JOIN mdm.process p ON p.process_id = ro.process_id
  LEFT JOIN planning.production_plan pp ON pp.production_plan_id = wo.production_plan_id
 WHERE wo.work_order_no IN ('WO-20261224-0001','WO-20261223-0003');
