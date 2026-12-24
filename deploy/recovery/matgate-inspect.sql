\pset pager off
\echo == PK-0001 · 0004 줄 상태
SELECT po.picking_order_no, po.status_code AS po_status, pl.line_no, l.lot_no, pl.planned_qty, pl.picked_qty, pl.status_code
FROM logistics.picking_line pl JOIN logistics.picking_order po ON po.picking_order_id = pl.picking_order_id LEFT JOIN trace.lot l ON l.lot_id = pl.lot_id
WHERE po.picking_order_no IN ('PK-20261224-0001','PK-20261224-0004') ORDER BY 1, 3;
\echo == 오늘 12시 이후 만든 분할 LOT(소포장)
SELECT c.lot_no AS bag_lot, c.initial_qty, c.status_code, c.source_type_code, c.source_id, p.lot_no AS from_lot, c.created_at AT TIME ZONE 'Asia/Seoul' AS created_kst
FROM trace.lot c LEFT JOIN trace.lot p ON p.lot_id = c.parent_lot_id
WHERE c.created_at >= '2026-12-24 03:00:00+00' AND c.parent_lot_id IS NOT NULL ORDER BY c.created_at;
\echo == 오늘 12시 이후 출고 문서
SELECT gi.goods_issue_no, gi.status_code, gi.created_at AT TIME ZONE 'Asia/Seoul' AS created_kst FROM logistics.goods_issue gi WHERE gi.created_at >= '2026-12-24 03:00:00+00' ORDER BY gi.created_at;
