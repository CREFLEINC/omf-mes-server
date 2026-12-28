\echo == 출고 요청 줄
SELECT r.issue_request_no, r.status_code, r.closed_at, r.cancelled_at, i.item_code, l.requested_qty, l.issued_qty
FROM logistics.material_issue_request r JOIN logistics.material_issue_request_line l USING (material_issue_request_id)
JOIN mdm.item i ON i.item_id = l.item_id
WHERE r.work_order_id = (SELECT work_order_id FROM production.work_order WHERE work_order_no='WO-20261228-0011') ORDER BY 1, i.item_code;
\echo == 받은 LOT 과 투입
SELECT i.item_code, lt.lot_no, srl.received_qty,
  (SELECT coalesce(sum(c.input_qty),0) FROM production.material_consumption c WHERE c.lot_id = srl.lot_id AND c.work_order_id = sr.work_order_id AND c.status_code='RECORDED') AS input_qty
FROM logistics.shopfloor_receipt sr JOIN logistics.shopfloor_receipt_line srl USING (shopfloor_receipt_id)
JOIN mdm.item i ON i.item_id = srl.item_id JOIN trace.lot lt ON lt.lot_id = srl.lot_id
WHERE sr.work_order_id = (SELECT work_order_id FROM production.work_order WHERE work_order_no='WO-20261228-0011') ORDER BY 1,2;
\echo == BOM 소요
SELECT i.item_code, bc.qty_per, bc.component_type_code FROM production.work_order w JOIN planning.production_plan p USING (production_plan_id)
JOIN planning.bom_component bc ON bc.bom_id = p.bom_id JOIN mdm.item i ON i.item_id = bc.component_item_id
WHERE w.work_order_no='WO-20261228-0011';
