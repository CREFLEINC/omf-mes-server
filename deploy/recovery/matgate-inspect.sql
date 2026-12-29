\pset pager off
\echo == 오늘(KST 12-29) 이후 바뀐 피킹 지시서 줄과 LOT 봉지 정보
SELECT po.picking_order_no, po.status_code AS po_st, po.item_level, pl.picking_line_id, i.item_code, l.lot_no,
       pl.planned_qty, pl.picked_qty, pl.status_code AS pl_st, u.uom_code,
       l.package_uom_id, pu.uom_code AS pack_uom, l.package_count, l.qty_per_package, l.initial_qty,
       (SELECT sum(b.on_hand_qty) FROM inventory.inventory_balance b WHERE b.lot_id = l.lot_id) AS on_hand,
       pl.updated_at AT TIME ZONE 'Asia/Ho_Chi_Minh' AS upd_local
FROM logistics.picking_line pl
JOIN logistics.picking_order po ON po.picking_order_id = pl.picking_order_id
JOIN mdm.item i ON i.item_id = pl.item_id
JOIN trace.lot l ON l.lot_id = pl.lot_id
JOIN mdm.uom u ON u.uom_id = pl.uom_id
LEFT JOIN mdm.uom pu ON pu.uom_id = l.package_uom_id
WHERE po.updated_at >= '2026-12-28 17:00:00+00' OR pl.updated_at >= '2026-12-28 17:00:00+00'
ORDER BY pl.updated_at DESC LIMIT 40;
