\echo '== WO-0004 출고 요청 줄'
SELECT r.issue_request_no, r.status_code, r.closed_at, r.cancelled_at, r.issue_work_date, i.item_code, l.requested_qty, l.issued_qty
  FROM logistics.material_issue_request r
  JOIN logistics.material_issue_request_line l ON l.material_issue_request_id = r.material_issue_request_id
  JOIN mdm.item i ON i.item_id = l.item_id
 WHERE r.work_order_id = 59 ORDER BY 1, 6;
\echo '== 그 요청의 피킹 지시'
SELECT o.picking_order_id, o.status_code, o.created_at AT TIME ZONE 'Asia/Seoul' kst, r.issue_request_no
  FROM logistics.picking_order o JOIN logistics.material_issue_request r
    ON o.source_document_type_code = 'MATERIAL_ISSUE_REQUEST' AND o.source_document_id = r.material_issue_request_id
 WHERE r.work_order_id = 59;
