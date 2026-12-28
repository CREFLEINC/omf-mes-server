SELECT w.work_order_no, w.status_code, w.order_qty, i.item_code, i.item_name, c.status_code AS c_status,
  sum(c.input_qty) AS input_sum, count(*) AS n, max(c.recorded_at AT TIME ZONE 'Asia/Seoul') AS last_kst
FROM production.material_consumption c JOIN production.work_order w USING (work_order_id) JOIN mdm.item i ON i.item_id = c.item_id
WHERE c.recorded_at >= now() - interval '3 hours'
GROUP BY 1,2,3,4,5,6 ORDER BY max(c.recorded_at) DESC LIMIT 20;
