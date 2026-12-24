\pset pager off
\echo == A. 오늘 12시(KST) 이후 재고 거래 유형별 건수
SELECT t.transaction_type_code, t.source_document_type_code, count(*) AS n, min(t.occurred_at AT TIME ZONE 'Asia/Seoul') AS first_kst, max(t.occurred_at AT TIME ZONE 'Asia/Seoul') AS last_kst
FROM inventory.inventory_transaction t WHERE t.occurred_at >= '2026-12-24 03:00:00+00' GROUP BY 1, 2 ORDER BY 3 DESC;

\echo == B. 오늘 12시 이후 자재 창고(MATERIAL 유형)로 들어온 줄
SELECT t.occurred_at AT TIME ZONE 'Asia/Seoul' AS at_kst, t.transaction_type_code AS type, i.item_code, l.lot_no, tl.qty,
       fw.warehouse_code AS from_wh, fl.location_code AS from_loc, tw.warehouse_code AS to_wh, tw.warehouse_type_code AS to_type, tloc.location_code AS to_loc, tloc.system_role_code AS to_role,
       tl.to_quality_status_code AS to_q, tl.to_inventory_status_code AS to_inv
FROM inventory.inventory_transaction_line tl JOIN inventory.inventory_transaction t ON t.inventory_transaction_id = tl.inventory_transaction_id
JOIN mdm.item i ON i.item_id = tl.item_id LEFT JOIN trace.lot l ON l.lot_id = tl.lot_id
LEFT JOIN mdm.warehouse fw ON fw.warehouse_id = tl.from_warehouse_id LEFT JOIN mdm.location fl ON fl.location_id = tl.from_location_id
LEFT JOIN mdm.warehouse tw ON tw.warehouse_id = tl.to_warehouse_id LEFT JOIN mdm.location tloc ON tloc.location_id = tl.to_location_id
WHERE t.occurred_at >= '2026-12-24 03:00:00+00' AND tw.warehouse_type_code = 'MATERIAL'
ORDER BY t.occurred_at DESC LIMIT 40;

\echo == C. 오늘 12시 이후 만든 피킹 지시 · 줄
SELECT po.picking_order_no, po.status_code AS po_status, po.created_at AT TIME ZONE 'Asia/Seoul' AS created_kst, w.warehouse_code, po.whole_lot,
       pl.line_no, i.item_code, l.lot_no, loc.location_code, pl.planned_qty, pl.picked_qty, pl.status_code AS line_status
FROM logistics.picking_order po JOIN mdm.warehouse w ON w.warehouse_id = po.warehouse_id
LEFT JOIN logistics.picking_line pl ON pl.picking_order_id = po.picking_order_id
LEFT JOIN mdm.item i ON i.item_id = pl.item_id LEFT JOIN trace.lot l ON l.lot_id = pl.lot_id LEFT JOIN mdm.location loc ON loc.location_id = pl.location_id
WHERE po.created_at >= '2026-12-24 00:00:00+00' OR po.updated_at >= '2026-12-24 03:00:00+00'
ORDER BY po.picking_order_id DESC, pl.line_no LIMIT 50;
