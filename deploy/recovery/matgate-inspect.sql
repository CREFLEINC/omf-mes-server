\echo '== 오늘(KST) 실적이 있는 W/O'
SELECT wo.work_order_no, i.item_code, i.item_type_code, wo.status_code, ro.material_input_managed AS scan,
       SUM(pr.good_qty) AS good
  FROM production.production_result pr
  JOIN production.work_order wo ON wo.work_order_id = pr.work_order_id
  JOIN mdm.item i ON i.item_id = wo.item_id
  JOIN planning.routing_operation ro ON ro.routing_operation_id = wo.routing_operation_id
 WHERE pr.occurred_at >= TIMESTAMPTZ '2026-12-28 00:00+09'
 GROUP BY 1,2,3,4,5 ORDER BY 1;
\echo '== 오늘 생산 LOT(반제품) 재고 위치'
SELECT l.lot_no, i.item_code, i.item_type_code, l.lot_type_code, l.status_code, w.warehouse_code, w.warehouse_type_code,
       b.inventory_status_code, b.available_qty
  FROM trace.lot l JOIN mdm.item i ON i.item_id = l.item_id
  LEFT JOIN inventory.inventory_balance b ON b.lot_id = l.lot_id AND b.available_qty <> 0
  LEFT JOIN mdm.warehouse w ON w.warehouse_id = b.warehouse_id
 WHERE l.created_at >= TIMESTAMPTZ '2026-12-28 00:00+09' AND i.item_type_code = 'SEMI_FINISHED'
 ORDER BY l.lot_no LIMIT 60;
\echo '== 오늘 시작 대기·진행 W/O (완제품)'
SELECT wo.work_order_no, i.item_code, i.item_type_code, wo.status_code, ro.material_input_managed AS scan, wo.planned_start_at
  FROM production.work_order wo JOIN mdm.item i ON i.item_id = wo.item_id
  JOIN planning.routing_operation ro ON ro.routing_operation_id = wo.routing_operation_id
 WHERE wo.updated_at >= TIMESTAMPTZ '2026-12-27 00:00+09' AND i.item_type_code = 'FINISHED'
 ORDER BY 1 LIMIT 40;
