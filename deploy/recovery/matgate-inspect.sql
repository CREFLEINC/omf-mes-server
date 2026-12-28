SELECT production_line_id, line_code, line_name FROM mdm.production_line WHERE line_name ILIKE '%사출%' OR line_code ILIKE '%INJ%' ORDER BY 1;
SELECT p.production_plan_id, p.plan_no, p.status_code, p.plan_date, p.planned_qty, l.line_name, s.shift_code, po.production_order_no, p.updated_at
FROM planning.production_plan p
LEFT JOIN mdm.production_line l ON l.production_line_id = p.planned_line_id
LEFT JOIN mdm.shift s ON s.shift_id = p.planned_shift_id
JOIN planning.production_order po ON po.production_order_id = p.production_order_id
WHERE p.plan_date >= DATE '2026-12-28' OR p.updated_at >= TIMESTAMPTZ '2026-12-28 06:00Z'
ORDER BY l.line_name NULLS LAST, p.plan_date, s.shift_code;
