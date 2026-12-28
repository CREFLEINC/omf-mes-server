\echo '== 완제품 W/O BOM 자재와 공장 재고(창고 유형별)'
SELECT wo.work_order_no, wo.order_qty, ci.item_code, ci.item_type_code, c.component_qty,
       (SELECT string_agg(w.warehouse_type_code || ':' || w.warehouse_code || '=' || round(s.q,1), ', ')
          FROM (SELECT b.warehouse_id, SUM(b.available_qty) q FROM inventory.inventory_balance b
                 WHERE b.item_id = c.component_item_id AND b.available_qty > 0 GROUP BY 1) s
          JOIN mdm.warehouse w ON w.warehouse_id = s.warehouse_id) AS stock
  FROM production.work_order wo
  JOIN planning.production_plan pp ON pp.production_plan_id = wo.production_plan_id
  JOIN planning.bom_component c ON c.bom_id = pp.bom_id
  JOIN mdm.item ci ON ci.item_id = c.component_item_id
 WHERE wo.work_order_no IN ('WO-20261228-0003','WO-20261228-0004')
 ORDER BY 1,3;
\echo '== 두 W/O 출고 요청'
SELECT wo.work_order_no, r.issue_request_no, r.status_code, w.warehouse_code, ci.item_code, l.request_qty, l.status_code AS line_status
  FROM logistics.material_issue_request r
  JOIN production.work_order wo ON wo.work_order_id = r.work_order_id
  JOIN logistics.material_issue_request_line l ON l.material_issue_request_id = r.material_issue_request_id
  JOIN mdm.item ci ON ci.item_id = l.item_id
  LEFT JOIN mdm.warehouse w ON w.warehouse_id = r.source_warehouse_id
 WHERE wo.work_order_no IN ('WO-20261228-0003','WO-20261228-0004') ORDER BY 1,2,5;
