SELECT w.work_order_id, w.work_order_no, w.status_code, w.production_plan_id, p.plan_no, p.status_code AS plan_status,
  po.production_order_no, e.equipment_code, e.equipment_name, l.line_name,
  w.planned_start_at AT TIME ZONE 'Asia/Ho_Chi_Minh' AS start_local, w.planned_end_at AT TIME ZONE 'Asia/Ho_Chi_Minh' AS end_local,
  w.created_at, w.updated_at
FROM production.work_order w
LEFT JOIN planning.production_plan p ON p.production_plan_id = w.production_plan_id
LEFT JOIN planning.production_order po ON po.production_order_id = p.production_order_id
LEFT JOIN mdm.equipment e ON e.equipment_id = w.planned_equipment_id
LEFT JOIN mdm.production_line l ON l.production_line_id = w.production_line_id
WHERE w.created_at >= TIMESTAMPTZ '2026-12-27 17:00Z' OR w.work_order_no ILIKE 'WO-20261228%'
ORDER BY w.work_order_id;
SELECT plant_id, timezone_code FROM mdm.plant;
