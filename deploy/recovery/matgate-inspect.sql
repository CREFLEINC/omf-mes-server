\echo '== 오늘 마감 조정(현장 반납 · 폐기 · 넘김)'
SELECT a.work_order_close_adjustment_id id, w.work_order_no, a.kind_code, i.item_code, l.lot_no, a.qty, a.terminal_kind_code term,
       a.created_at AT TIME ZONE 'Asia/Seoul' kst, a.cancelled_at IS NOT NULL AS cancelled, a.lot_id
  FROM production.work_order_close_adjustment a JOIN production.work_order w ON w.work_order_id = a.work_order_id
  JOIN trace.lot l ON l.lot_id = a.lot_id JOIN mdm.item i ON i.item_id = l.item_id
 WHERE a.created_at >= TIMESTAMPTZ '2026-12-28 00:00+09' AND a.kind_code <> 'TRANSFER' ORDER BY a.created_at;
\echo '== 오늘 라벨 발행(자재 LOT 재인쇄 포함)'
SELECT d.document_type_code, d.reissue_reason_code, d.target_type_code, d.print_outcome_code, d.issued_at AT TIME ZONE 'Asia/Seoul' kst, l.lot_no, d.lot_id
  FROM app.document_issue_log d LEFT JOIN trace.lot l ON l.lot_id = d.lot_id
 WHERE d.issued_at >= TIMESTAMPTZ '2026-12-28 12:00+09' ORDER BY d.issued_at;
\echo '== 오늘 반납 12건의 LOT'
SELECT r.material_return_no, ln.lot_id, l.lot_no, ln.return_qty FROM production.material_return r
  JOIN production.material_return_line ln ON ln.material_return_id = r.material_return_id JOIN trace.lot l ON l.lot_id = ln.lot_id
 WHERE r.created_at >= TIMESTAMPTZ '2026-12-28 00:00+09' ORDER BY 1;
