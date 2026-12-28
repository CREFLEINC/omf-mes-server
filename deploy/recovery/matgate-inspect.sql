\echo '== WO-0004 출고 LOT (피킹 경로)'
SELECT gi.goods_issue_no, gi.status_code, gi.issued_at AT TIME ZONE 'Asia/Seoul' kst, i.item_code, l.lot_no, l.lot_type_code, gil.issue_qty,
       (SELECT COALESCE(SUM(mc.input_qty),0) FROM production.material_consumption mc WHERE mc.work_order_id = 59 AND mc.lot_id = gil.lot_id AND mc.status_code = 'RECORDED') AS input_qty
  FROM logistics.goods_issue_line gil
  JOIN logistics.goods_issue gi ON gi.goods_issue_id = gil.goods_issue_id
  LEFT JOIN logistics.picking_line pl ON pl.picking_line_id = gil.picking_line_id
  LEFT JOIN logistics.material_issue_request_line mirl ON mirl.material_issue_request_line_id = pl.material_issue_request_line_id
  LEFT JOIN logistics.material_issue_request mir ON mir.material_issue_request_id = mirl.material_issue_request_id
  JOIN trace.lot l ON l.lot_id = gil.lot_id JOIN mdm.item i ON i.item_id = gil.item_id
 WHERE mir.work_order_id = 59 ORDER BY 3, 4;
\echo '== WO-0004 로 받은 넘김'
SELECT a.work_order_id AS from_wo, w.work_order_no AS from_no, i.item_code, l.lot_no, a.qty, a.created_at AT TIME ZONE 'Asia/Seoul' kst,
       (SELECT COALESCE(SUM(mc.input_qty),0) FROM production.material_consumption mc WHERE mc.work_order_id = 59 AND mc.lot_id = a.lot_id AND mc.status_code = 'RECORDED') AS input_qty
  FROM production.work_order_close_adjustment a JOIN production.work_order w ON w.work_order_id = a.work_order_id
  JOIN trace.lot l ON l.lot_id = a.lot_id JOIN mdm.item i ON i.item_id = l.item_id
 WHERE a.to_work_order_id = 59 AND a.kind_code = 'TRANSFER' AND a.cancelled_at IS NULL ORDER BY 6;
\echo '== WO-0003 상태와 마감 조정'
SELECT w.work_order_no, w.status_code, a.kind_code, i.item_code, l.lot_no, a.qty, a.to_work_order_id
  FROM production.work_order w LEFT JOIN production.work_order_close_adjustment a ON a.work_order_id = w.work_order_id AND a.cancelled_at IS NULL
  LEFT JOIN trace.lot l ON l.lot_id = a.lot_id LEFT JOIN mdm.item i ON i.item_id = l.item_id
 WHERE w.work_order_no IN ('WO-20261228-0003','WO-20261228-0004') ORDER BY 1, 4;
