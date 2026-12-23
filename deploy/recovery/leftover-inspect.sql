-- 읽기만. 공장 전체 기준 PDA 적치 · 피킹 남은 건 (2026-12-23 2차)
\echo '== A. 단말 (모바일 · 활성)'
SELECT t.terminal_id, t.terminal_code, t.terminal_type_code, t.plant_id, t.warehouse_id, t.status_code, t.is_active, t.token_issued_at, t.registration_confirmed_at
  FROM mdm.terminal t WHERE t.terminal_type_code <> 'POP' ORDER BY t.terminal_id;
\echo '== B. 적치 지시 PENDING (공장별)'
SELECT l.plant_id, t.putaway_task_no, l.lot_no, i.item_code, t.task_qty, w.warehouse_code from_wh,
       CASE WHEN t.goods_receipt_line_id IS NOT NULL THEN 'GR' WHEN t.shopfloor_receipt_line_id IS NOT NULL THEN 'SFR' WHEN t.material_return_line_id IS NOT NULL THEN 'RETURN' ELSE '-' END src, t.created_at
  FROM logistics.putaway_task t JOIN trace.lot l ON l.lot_id=t.lot_id JOIN mdm.item i ON i.item_id=t.item_id
  JOIN mdm.location lo ON lo.location_id=t.from_location_id JOIN mdm.warehouse w ON w.warehouse_id=lo.warehouse_id
 WHERE t.status_code='PENDING' ORDER BY 1, t.putaway_task_id;
\echo '== C. 적치 대기 LOT 후보 (공장별)'
SELECT l.plant_id, l.lot_id, l.lot_no, i.item_code, l.initial_qty, l.source_type_code, il.inbound_lot_no, il.status_code il_st, l.created_at,
       EXISTS (SELECT 1 FROM inventory.inventory_balance b WHERE b.lot_id=l.lot_id AND b.on_hand_qty<>0) has_stock
  FROM trace.lot l JOIN mdm.item i ON i.item_id=l.item_id LEFT JOIN trace.inbound_lot il ON il.inbound_lot_id=l.inbound_lot_id
 WHERE l.status_code IN ('NORMAL','DEFECTIVE') AND l.source_type_code IN ('INBOUND_RECEIPT_LINE','LOT_SPLIT')
   AND (l.inbound_lot_id IS NULL OR il.status_code='RECEIVED')
   AND NOT EXISTS (SELECT 1 FROM logistics.goods_receipt_line g JOIN logistics.goods_receipt r ON r.goods_receipt_id=g.goods_receipt_id WHERE g.lot_id=l.lot_id AND r.status_code IN ('POSTED','CANCEL_REQUESTED'))
   AND NOT EXISTS (SELECT 1 FROM logistics.putaway_task t WHERE t.lot_id=l.lot_id AND t.status_code='PENDING')
 ORDER BY 1, l.lot_id;
\echo '== D. 피킹 지시 상태별 (공장 · 출처 · 통째 여부)'
SELECT w.plant_id, p.status_code, p.source_document_type_code, p.whole_lot, count(*), string_agg(p.picking_order_no, ', ' ORDER BY p.picking_order_id) nos
  FROM logistics.picking_order p JOIN mdm.warehouse w ON w.warehouse_id=p.warehouse_id GROUP BY 1,2,3,4 ORDER BY 1,2;
\echo '== E. 이동 중 재고 이동'
SELECT stock_transfer_no, status_code, from_warehouse_id, to_warehouse_id, shipped_at FROM logistics.stock_transfer WHERE received_at IS NULL AND status_code NOT IN ('CANCELLED','RECEIVED') ORDER BY 1;
\echo '== F. 입하 문서 (공장별 · 상태별)'
SELECT r.plant_id, r.status_code, count(*), string_agg(r.inbound_receipt_no, ', ' ORDER BY r.inbound_receipt_id) nos, max(r.created_at) last_at FROM logistics.inbound_receipt r GROUP BY 1,2 ORDER BY 1,2;
\echo '== G. 입하 LOT (상태별)'
SELECT plant_id, status_code, count(*) FROM trace.inbound_lot GROUP BY 1,2 ORDER BY 1,2;
