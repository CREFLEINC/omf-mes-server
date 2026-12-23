-- 읽기만. 공장 4 PDA 의 적치 · 피킹 남은 건 확인 (2026-12-23)
\echo '== 1. 적치 지시 PENDING'
SELECT t.putaway_task_id, t.putaway_task_no, l.lot_no, i.item_code, t.task_qty, t.goods_receipt_line_id, t.shopfloor_receipt_line_id, t.material_return_line_id, t.created_at
  FROM logistics.putaway_task t JOIN trace.lot l ON l.lot_id=t.lot_id JOIN mdm.item i ON i.item_id=t.item_id
 WHERE t.status_code='PENDING' AND l.plant_id=4 ORDER BY t.putaway_task_id;
\echo '== 2. 적치 대기 LOT 후보 (입하에서 옴 · 입고 없음 · 지시 없음)'
SELECT l.lot_id, l.lot_no, l.status_code lot_st, i.item_code, l.source_type_code, l.source_id, il.inbound_lot_no, il.status_code il_st,
       r.inbound_receipt_id, r.inbound_receipt_no, r.status_code ir_st, l.created_at
  FROM trace.lot l JOIN mdm.item i ON i.item_id=l.item_id
  LEFT JOIN trace.inbound_lot il ON il.inbound_lot_id=l.inbound_lot_id
  LEFT JOIN logistics.inbound_receipt_line rl ON l.source_type_code='INBOUND_RECEIPT_LINE' AND rl.inbound_receipt_line_id=l.source_id
  LEFT JOIN logistics.inbound_receipt r ON r.inbound_receipt_id=rl.inbound_receipt_id
 WHERE l.plant_id=4 AND l.status_code IN ('NORMAL','DEFECTIVE') AND l.source_type_code IN ('INBOUND_RECEIPT_LINE','LOT_SPLIT')
   AND (l.inbound_lot_id IS NULL OR il.status_code='RECEIVED')
   AND NOT EXISTS (SELECT 1 FROM logistics.goods_receipt_line g JOIN logistics.goods_receipt gr ON gr.goods_receipt_id=g.goods_receipt_id WHERE g.lot_id=l.lot_id AND gr.status_code IN ('POSTED','CANCEL_REQUESTED'))
   AND NOT EXISTS (SELECT 1 FROM logistics.putaway_task t WHERE t.lot_id=l.lot_id AND t.status_code='PENDING')
 ORDER BY l.lot_id;
\echo '== 3. 입하 문서 상태 요약 (공장 4)'
SELECT status_code, count(*) FROM logistics.inbound_receipt WHERE plant_id=4 GROUP BY 1;
\echo '== 4. 피킹 지시 REGISTERED (자재 출고 요청)'
SELECT p.picking_order_id, p.picking_order_no, p.whole_lot, p.source_document_type_code, p.source_document_id, m.issue_request_no, m.status_code mir_st, m.request_type_code, w.warehouse_code, p.created_at,
       (SELECT count(*) FROM logistics.picking_line pl WHERE pl.picking_order_id=p.picking_order_id) lines
  FROM logistics.picking_order p JOIN mdm.warehouse w ON w.warehouse_id=p.warehouse_id
  LEFT JOIN logistics.material_issue_request m ON p.source_document_type_code='MATERIAL_ISSUE_REQUEST' AND m.material_issue_request_id=p.source_document_id
 WHERE p.status_code='REGISTERED' AND w.plant_id=4 ORDER BY p.picking_order_id;
\echo '== 5. 열린 자재 출고 요청 (공장 4)'
SELECT m.material_issue_request_id, m.issue_request_no, m.status_code, m.request_type_code, m.whole_lot, m.created_at
  FROM logistics.material_issue_request m LEFT JOIN mdm.warehouse w ON w.warehouse_id=m.source_warehouse_id
 WHERE m.status_code NOT IN ('CLOSED','CANCELLED','COMPLETED') ORDER BY 1;
