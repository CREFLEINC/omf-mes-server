\pset format unaligned
\echo == TASKS (적치 지시 대기)
SELECT t.putaway_task_no, i.item_code, l.lot_no, t.task_qty, w.warehouse_name, rl.location_code rec_loc, rl.location_name rec_name
  FROM logistics.putaway_task t JOIN trace.lot l ON l.lot_id = t.lot_id JOIN mdm.item i ON i.item_id = t.item_id
  LEFT JOIN mdm.location rl ON rl.location_id = t.recommended_location_id LEFT JOIN mdm.warehouse w ON w.warehouse_id = rl.warehouse_id
 WHERE t.status_code = 'PENDING' ORDER BY t.created_at;
\echo == PENDING_LOTS (지시 없는 적치 대기 + 품목 지정 위치)
WITH cand AS (
  SELECT l.lot_id, l.lot_no, l.plant_id, l.item_id, l.status_code, il.inbound_lot_no, il.received_closed_at
    FROM trace.lot l LEFT JOIN trace.inbound_lot il ON il.inbound_lot_id = l.inbound_lot_id
   WHERE l.status_code IN ('NORMAL','DEFECTIVE') AND l.source_type_code IN ('INBOUND_RECEIPT_LINE','LOT_SPLIT')
     AND (l.inbound_lot_id IS NULL OR il.status_code = 'RECEIVED')
     AND NOT EXISTS (SELECT 1 FROM logistics.goods_receipt_line g JOIN logistics.goods_receipt r ON r.goods_receipt_id = g.goods_receipt_id
                      WHERE g.lot_id = l.lot_id AND r.status_code IN ('POSTED','CANCEL_REQUESTED'))
     AND NOT EXISTS (SELECT 1 FROM logistics.putaway_task t WHERE t.lot_id = l.lot_id AND t.status_code = 'PENDING')
)
SELECT c.lot_no, i.item_code, i.item_name, c.status_code, c.inbound_lot_no, c.received_closed_at::date closed,
       COALESCE((SELECT string_agg(w.warehouse_name || ':' || loc.location_code, ', ' ORDER BY w.warehouse_code, loc.location_code)
                   FROM mdm.location_item li JOIN mdm.location loc ON loc.location_id = li.location_id
                   JOIN mdm.warehouse w ON w.warehouse_id = loc.warehouse_id
                  WHERE li.item_id = c.item_id AND w.plant_id = c.plant_id AND w.is_active AND loc.is_active
                    AND w.is_defect = (c.status_code = 'DEFECTIVE')
                    AND NOT EXISTS (SELECT 1 FROM mdm.location ch WHERE ch.parent_location_id = loc.location_id AND ch.is_active)
                    AND (loc.system_role_code IS NULL OR loc.system_role_code <> 'PUTAWAY_STAGING')), '(지정 위치 없음)') designated
  FROM cand c JOIN mdm.item i ON i.item_id = c.item_id
 ORDER BY c.received_closed_at NULLS FIRST, c.inbound_lot_no, c.lot_no;
