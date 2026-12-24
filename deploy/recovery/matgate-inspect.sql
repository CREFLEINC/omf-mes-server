\pset pager off
\echo == A. 오늘(KST 12-24) 완료된 적치 — 오후 위주
SELECT pt.putaway_task_no, pt.completed_at AT TIME ZONE 'Asia/Seoul' AS done_kst, i.item_code, l.lot_no, l.status_code AS lot_status, l.created_at AT TIME ZONE 'Asia/Seoul' AS lot_created_kst,
       pt.task_qty, w.warehouse_code, w.warehouse_type_code AS wh_type, loc.location_code AS actual_loc
FROM logistics.putaway_task pt JOIN mdm.item i ON i.item_id = pt.item_id LEFT JOIN trace.lot l ON l.lot_id = pt.lot_id
LEFT JOIN mdm.location loc ON loc.location_id = pt.actual_location_id LEFT JOIN mdm.warehouse w ON w.warehouse_id = loc.warehouse_id
WHERE pt.completed_at >= '2026-12-24 03:00:00+00' ORDER BY pt.completed_at DESC LIMIT 40;

\echo == B. 그 LOT 들의 지금 재고 행
SELECT l.lot_no, w.warehouse_code, w.warehouse_type_code AS wh_type, loc.location_code, loc.system_role_code AS role, b.inventory_status_code AS inv, b.quality_status_code AS q,
       b.on_hand_qty, b.reserved_qty, b.picked_qty, b.blocked_qty, b.available_qty
FROM inventory.inventory_balance b JOIN trace.lot l ON l.lot_id = b.lot_id JOIN mdm.warehouse w ON w.warehouse_id = b.warehouse_id JOIN mdm.location loc ON loc.location_id = b.location_id
WHERE b.lot_id IN (SELECT lot_id FROM logistics.putaway_task WHERE completed_at >= '2026-12-24 03:00:00+00' AND lot_id IS NOT NULL) AND b.on_hand_qty <> 0
ORDER BY l.lot_no, w.warehouse_code LIMIT 60;

\echo == C. 그 품목들의 열린 피킹 줄(지시 · 배정 LOT · 위치 · 수량)
SELECT po.picking_order_no, po.status_code AS po_status, po.created_at AT TIME ZONE 'Asia/Seoul' AS po_created_kst, w.warehouse_code, po.whole_lot,
       pl.line_no, i.item_code, l.lot_no, loc.location_code, pl.planned_qty, pl.picked_qty, pl.status_code AS line_status, pl.recommended
FROM logistics.picking_line pl JOIN logistics.picking_order po ON po.picking_order_id = pl.picking_order_id
JOIN mdm.item i ON i.item_id = pl.item_id LEFT JOIN trace.lot l ON l.lot_id = pl.lot_id LEFT JOIN mdm.location loc ON loc.location_id = pl.location_id
JOIN mdm.warehouse w ON w.warehouse_id = po.warehouse_id
WHERE pl.item_id IN (SELECT item_id FROM logistics.putaway_task WHERE completed_at >= '2026-12-24 03:00:00+00')
  AND po.created_at >= '2026-12-23 00:00:00+00'
ORDER BY po.picking_order_id DESC, pl.line_no LIMIT 60;

\echo == D. 보류 중인 그 LOT
SELECT l.lot_no, h.hold_reason_code, h.created_at AT TIME ZONE 'Asia/Seoul' AS held_kst
FROM trace.lot_hold h JOIN trace.lot l ON l.lot_id = h.lot_id
WHERE h.released_at IS NULL AND h.lot_id IN (SELECT lot_id FROM logistics.putaway_task WHERE completed_at >= '2026-12-24 03:00:00+00');
