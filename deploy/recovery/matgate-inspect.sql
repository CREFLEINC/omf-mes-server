SELECT e.equipment_id, e.equipment_code, e.equipment_name, e.plant_id, l.line_name, e.status_code
FROM mdm.equipment e LEFT JOIN mdm.production_line l ON l.production_line_id = e.production_line_id
WHERE e.equipment_name ILIKE '%사출%' OR l.line_name ILIKE '%사출%' ORDER BY e.equipment_id;
SELECT w.work_order_no, w.status_code, r.resource_type_code, e.equipment_name, r.created_at
FROM production.work_order_resource_assignment r JOIN production.work_order w USING (work_order_id)
LEFT JOIN mdm.equipment e ON e.equipment_id = r.equipment_id
WHERE w.created_at >= TIMESTAMPTZ '2026-12-27 17:00Z' ORDER BY 1;
