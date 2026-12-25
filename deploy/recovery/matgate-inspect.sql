\echo === FIELD_RETURN (last 2 days)
SELECT a.work_order_close_adjustment_id id, wo.work_order_no, a.kind_code, l.lot_no, a.qty, a.stock_posted, a.cancelled_at IS NOT NULL cancelled, to_char(a.created_at AT TIME ZONE 'Asia/Seoul','MM-DD HH24:MI') at
FROM production.work_order_close_adjustment a JOIN production.work_order wo ON wo.work_order_id=a.work_order_id JOIN trace.lot l ON l.lot_id=a.lot_id
WHERE a.created_at > now()-interval '2 days' ORDER BY a.created_at;
\echo === material_return (last 2 days)
SELECT r.material_return_no, r.status_code, w.warehouse_code, l.lot_no, rl.return_qty, rl.attribution_code, loc.location_code dest_loc, to_char(r.created_at AT TIME ZONE 'Asia/Seoul','MM-DD HH24:MI') at
FROM production.material_return r JOIN production.material_return_line rl ON rl.material_return_id=r.material_return_id JOIN mdm.warehouse w ON w.warehouse_id=r.destination_warehouse_id JOIN trace.lot l ON l.lot_id=rl.lot_id LEFT JOIN mdm.location loc ON loc.location_id=rl.destination_location_id
WHERE r.created_at > now()-interval '2 days' ORDER BY r.created_at;
\echo === balances of those lots
SELECT l.lot_no, w.warehouse_code, loc.location_code, b.inventory_status_code, b.quality_status_code, b.on_hand_qty
FROM inventory.inventory_balance b JOIN trace.lot l ON l.lot_id=b.lot_id JOIN mdm.warehouse w ON w.warehouse_id=b.warehouse_id LEFT JOIN mdm.location loc ON loc.location_id=b.location_id
WHERE b.lot_id IN (SELECT lot_id FROM production.work_order_close_adjustment WHERE created_at > now()-interval '2 days' AND kind_code='FIELD_RETURN') AND b.on_hand_qty<>0 ORDER BY 1,2;
\echo === in-transit balances by warehouse
SELECT w.warehouse_code, count(*), sum(b.on_hand_qty) FROM inventory.inventory_balance b JOIN mdm.warehouse w ON w.warehouse_id=b.warehouse_id WHERE b.inventory_status_code='IN_TRANSIT' AND b.on_hand_qty<>0 GROUP BY 1;
