WITH w AS (SELECT work_order_id FROM production.work_order WHERE work_order_no='WO-20261228-0011'),
iss AS (
  SELECT gil.lot_id, gil.item_id, sum(gil.issue_qty) AS issued, max(gi.status_code) AS gi_status
  FROM logistics.goods_issue_line gil JOIN logistics.goods_issue gi ON gi.goods_issue_id = gil.goods_issue_id
  JOIN logistics.picking_line pl ON pl.picking_line_id = gil.picking_line_id
  JOIN logistics.material_issue_request_line mirl ON mirl.material_issue_request_line_id = pl.material_issue_request_line_id
  JOIN logistics.material_issue_request mir ON mir.material_issue_request_id = mirl.material_issue_request_id, w
  WHERE mir.work_order_id = w.work_order_id GROUP BY 1,2),
inp AS (
  SELECT c.lot_id, sum(c.input_qty) AS input FROM production.material_consumption c, w
  WHERE c.work_order_id = w.work_order_id AND c.status_code='RECORDED' GROUP BY 1)
SELECT i.item_code, lt.lot_no, lt.lot_type_code, iss.gi_status, iss.issued, coalesce(inp.input,0) AS input
FROM iss FULL JOIN inp ON inp.lot_id = iss.lot_id
JOIN trace.lot lt ON lt.lot_id = coalesce(iss.lot_id, inp.lot_id) JOIN mdm.item i ON i.item_id = lt.item_id
ORDER BY 1,2;
SELECT kind_code, lot_id, qty, cancelled_at FROM production.work_order_close_adjustment, (SELECT work_order_id FROM production.work_order WHERE work_order_no='WO-20261228-0011') w2 WHERE work_order_close_adjustment.work_order_id = w2.work_order_id;
