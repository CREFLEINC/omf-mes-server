SELECT w.work_order_no, i.item_code, l.line_name, e.equipment_name, w.status_code,
  w.planned_start_at AT TIME ZONE 'Asia/Seoul' AS start_kst, w.planned_end_at AT TIME ZONE 'Asia/Seoul' AS end_kst,
  w.created_at AT TIME ZONE 'Asia/Seoul' AS created_kst, w.released_at AT TIME ZONE 'Asia/Seoul' AS released_kst,
  w.completed_at AT TIME ZONE 'Asia/Seoul' AS completed_kst, w.closed_at AT TIME ZONE 'Asia/Seoul' AS closed_kst
FROM production.work_order w JOIN mdm.item i USING (item_id)
LEFT JOIN mdm.production_line l ON l.production_line_id = w.production_line_id
LEFT JOIN mdm.equipment e ON e.equipment_id = w.planned_equipment_id
WHERE w.work_order_id BETWEEN 50 AND 70 ORDER BY w.work_order_id;
