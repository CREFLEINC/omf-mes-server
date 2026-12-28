\echo '== W/O 별 공정 자재 확보 확인 · 투입 스캔'
SELECT wo.work_order_no, i.item_type_code, p.process_code, p.process_name, p.material_ready_required, ro.material_input_managed, wo.status_code
  FROM production.work_order wo JOIN mdm.item i ON i.item_id = wo.item_id
  JOIN planning.routing_operation ro ON ro.routing_operation_id = wo.routing_operation_id
  JOIN mdm.process p ON p.process_id = ro.process_id
 WHERE wo.work_order_no IN ('WO-20261228-0001','WO-20261228-0003','WO-20261228-0004');
\echo '== 반제품 W/O 출고 요청'
SELECT r.issue_request_no, r.status_code, ci.item_code, l.requested_qty, l.issued_qty
  FROM logistics.material_issue_request r JOIN production.work_order wo ON wo.work_order_id = r.work_order_id
  JOIN logistics.material_issue_request_line l ON l.material_issue_request_id = r.material_issue_request_id
  JOIN mdm.item ci ON ci.item_id = l.item_id
 WHERE wo.work_order_no = 'WO-20261228-0001' ORDER BY 1,3;
