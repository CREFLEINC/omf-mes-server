\echo '== 최근 반납(12-27 이후)'
SELECT r.material_return_no, r.status_code, r.terminal_kind_code, w.warehouse_code, w.warehouse_type_code, wo.work_order_no,
       r.requested_at AT TIME ZONE 'Asia/Seoul' req, r.received_at AT TIME ZONE 'Asia/Seoul' rcv, r.auto_consumption_id IS NOT NULL AS auto,
       (SELECT count(*) FROM production.material_return_line l WHERE l.material_return_id = r.material_return_id) lines
  FROM production.material_return r LEFT JOIN mdm.warehouse w ON w.warehouse_id = r.destination_warehouse_id
  LEFT JOIN production.work_order wo ON wo.work_order_id = r.work_order_id
 WHERE r.created_at >= TIMESTAMPTZ '2026-12-27 00:00+09' ORDER BY r.created_at;
\echo '== 그 반납 줄과 적치 작업'
SELECT r.material_return_no, i.item_code, l.lot_id, l.return_qty, l.attribution_code, loc.location_code AS dest_loc,
       pt.putaway_task_id, pt.status_code AS putaway
  FROM production.material_return r JOIN production.material_return_line l ON l.material_return_id = r.material_return_id
  JOIN mdm.item i ON i.item_id = l.item_id LEFT JOIN mdm.location loc ON loc.location_id = l.destination_location_id
  LEFT JOIN logistics.putaway_task pt ON pt.material_return_line_id = l.material_return_line_id
 WHERE r.created_at >= TIMESTAMPTZ '2026-12-27 00:00+09' ORDER BY 1, 2;
