SELECT DISTINCT po.production_order_no, i.item_code, m.process_id, e.equipment_name, m.is_default, m.is_active
FROM production.work_order w JOIN mdm.item i ON i.item_id = w.item_id
LEFT JOIN planning.production_plan p ON p.production_plan_id = w.production_plan_id
LEFT JOIN planning.production_order po ON po.production_order_id = p.production_order_id
LEFT JOIN mdm.item_resource_map m ON m.item_id = w.item_id AND m.is_default AND m.is_active
LEFT JOIN mdm.equipment e ON e.equipment_id = m.equipment_id
WHERE w.created_at >= TIMESTAMPTZ '2026-12-28 05:00Z' ORDER BY 2;
