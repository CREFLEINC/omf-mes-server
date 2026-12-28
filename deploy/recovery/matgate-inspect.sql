WITH w AS (SELECT work_order_id FROM production.work_order WHERE work_order_no='WO-20261228-0011')
SELECT i.item_code, lt.lot_no, gi.status_code AS gi_status, gil.issue_qty, sr.status_code AS sr_status, srl.received_qty,
  (SELECT coalesce(sum(c.input_qty),0) FROM production.material_consumption c, w WHERE c.lot_id = gil.lot_id AND c.work_order_id = w.work_order_id AND c.status_code='RECORDED') AS input_qty
FROM w JOIN logistics.material_issue_request r ON r.work_order_id = w.work_order_id
JOIN logistics.goods_issue gi ON gi.source_document_id = r.material_issue_request_id
JOIN logistics.goods_issue_line gil ON gil.goods_issue_id = gi.goods_issue_id
JOIN mdm.item i ON i.item_id = gil.item_id JOIN trace.lot lt ON lt.lot_id = gil.lot_id
LEFT JOIN logistics.shopfloor_receipt_line srl ON srl.goods_issue_line_id = gil.goods_issue_line_id
LEFT JOIN logistics.shopfloor_receipt sr ON sr.shopfloor_receipt_id = srl.shopfloor_receipt_id
ORDER BY 1,2;
