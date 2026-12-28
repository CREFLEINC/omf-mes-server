\echo '== 진행 중 W/O'
SELECT work_order_id, work_order_no, status_code FROM production.work_order WHERE status_code = 'IN_PROGRESS' ORDER BY 1;
\echo '== 진행 중 W/O 로 간 출고 LOT 과 투입 여부'
WITH wo AS (SELECT work_order_id, work_order_no FROM production.work_order WHERE status_code = 'IN_PROGRESS'),
gi AS (
  SELECT wo.work_order_no, g.goods_issue_no, g.issue_type_code, g.status_code, g.issued_at, gl.lot_id, gl.item_id, gl.issue_qty, g.destination_type_code
    FROM logistics.goods_issue g JOIN logistics.goods_issue_line gl ON gl.goods_issue_id = g.goods_issue_id
    LEFT JOIN logistics.material_issue_request r ON g.source_document_type_code = 'MATERIAL_ISSUE_REQUEST' AND r.material_issue_request_id = g.source_document_id
    JOIN wo ON wo.work_order_id = COALESCE(r.work_order_id, CASE WHEN g.destination_type_code = 'WORK_ORDER' THEN g.destination_id END))
SELECT gi.work_order_no, gi.goods_issue_no, gi.status_code, gi.issued_at AT TIME ZONE 'Asia/Seoul' AS kst, i.item_code, l.lot_no, gi.issue_qty,
       (SELECT COALESCE(SUM(mc.input_qty),0) FROM production.material_consumption mc JOIN production.work_order w ON w.work_order_id = mc.work_order_id
         WHERE w.work_order_no = gi.work_order_no AND mc.lot_id = gi.lot_id AND mc.status_code = 'RECORDED') AS input_qty
  FROM gi JOIN mdm.item i ON i.item_id = gi.item_id JOIN trace.lot l ON l.lot_id = gi.lot_id
 ORDER BY 1, 4, 5;
\echo '== 진행 중 W/O 투입 기록'
SELECT w.work_order_no, i.item_code, l.lot_no, mc.input_qty, mc.status_code, mc.recorded_at AT TIME ZONE 'Asia/Seoul' kst
  FROM production.material_consumption mc JOIN production.work_order w ON w.work_order_id = mc.work_order_id
  JOIN mdm.item i ON i.item_id = mc.item_id JOIN trace.lot l ON l.lot_id = mc.lot_id
 WHERE w.status_code = 'IN_PROGRESS' ORDER BY 1, 6;
\echo '== WO-0004 출고 원천 종류'
SELECT g.source_document_type_code, g.destination_type_code, g.destination_id, count(*) FROM logistics.goods_issue g
 WHERE g.issued_at >= TIMESTAMPTZ '2026-12-28 00:00+09' GROUP BY 1,2,3 ORDER BY 4 DESC;
