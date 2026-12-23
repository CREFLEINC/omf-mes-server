-- 읽기만. 오늘 출력한 라벨 기록 (2026-12-23)
\echo '== 1. 오늘 라벨 발행 기록'
SELECT d.document_issue_log_id, d.document_type_code, d.target_type_code, d.target_id, tl.lot_no target_lot, l.lot_no lot_no, d.issue_seq, d.reissue_reason_code,
       t.terminal_code, d.print_outcome_code, d.issued_at,
       (SELECT string_agg(w.warehouse_code||':'||b.on_hand_qty::int, ', ') FROM inventory.inventory_balance b JOIN mdm.warehouse w ON w.warehouse_id=b.warehouse_id WHERE b.lot_id=d.lot_id AND b.on_hand_qty<>0) stock_now
  FROM app.document_issue_log d LEFT JOIN trace.lot l ON l.lot_id=d.lot_id LEFT JOIN trace.lot tl ON d.target_type_code='LOT' AND tl.lot_id=d.target_id
  LEFT JOIN mdm.terminal t ON t.terminal_id=d.terminal_id
 WHERE d.issued_at >= '2026-12-22 15:00+00' ORDER BY d.issued_at;
\echo '== 2. PK-20261223-0009 지금 줄'
SELECT pl.line_no, l.lot_no, lo.location_code, pl.planned_qty, pl.picked_qty, pl.status_code, pl.updated_at
  FROM logistics.picking_line pl JOIN logistics.picking_order p ON p.picking_order_id=pl.picking_order_id LEFT JOIN trace.lot l ON l.lot_id=pl.lot_id LEFT JOIN mdm.location lo ON lo.location_id=pl.location_id
 WHERE p.picking_order_no='PK-20261223-0009' ORDER BY 1;
