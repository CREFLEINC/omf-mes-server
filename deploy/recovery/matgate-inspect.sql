SELECT r.source_document_type_code, r.status_code, count(*), sum(r.reserved_qty-r.released_qty-r.consumed_qty) open_qty, min(r.created_at)::date, max(r.created_at)::date
FROM inventory.inventory_reservation r WHERE r.reserved_qty>r.released_qty+r.consumed_qty GROUP BY 1,2;
SELECT po.source_document_type_code, po.status_code, count(DISTINCT po.picking_order_id) orders, count(*) FILTER (WHERE pl.picked_qty>0) picked_lines
FROM logistics.picking_order po JOIN logistics.picking_line pl USING(picking_order_id) GROUP BY 1,2 ORDER BY 1,2;
SELECT m.request_type_code, m.status_code, count(*), bool_or(m.work_order_id IS NOT NULL) wo, bool_or(m.demand_work_order_id IS NOT NULL) dwo
FROM logistics.material_issue_request m GROUP BY 1,2 ORDER BY 1,2;
