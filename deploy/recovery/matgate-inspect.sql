SELECT lot_type_code, source_type_code, count(*) FROM trace.lot GROUP BY 1,2 ORDER BY 1,2;
SELECT l.source_type_code, count(DISTINCT l.lot_id) FROM inventory.inventory_transaction t
 JOIN inventory.inventory_transaction_line tl USING(inventory_transaction_id,business_date)
 JOIN trace.lot l ON l.lot_id=tl.lot_id
 WHERE t.transaction_type_code IN ('LOT_SPLIT','PRODUCTION_OUTPUT','SHOPFLOOR_RECEIPT') GROUP BY 1;
SELECT issue_type_code, count(*) FROM logistics.goods_issue GROUP BY 1;
SELECT request_type_code, count(*) FROM logistics.material_issue_request GROUP BY 1;
SELECT status_code, count(*) FROM inventory.inventory_count GROUP BY 1;
SELECT count(*) AS "잔량≠거래합" FROM (
 SELECT b.inventory_balance_id FROM inventory.inventory_balance b
 LEFT JOIN LATERAL (SELECT sum(CASE WHEN tl.to_location_id=b.location_id AND tl.to_warehouse_id=b.warehouse_id AND tl.to_quality_status_code=b.quality_status_code AND tl.to_inventory_status_code=b.inventory_status_code THEN tl.qty ELSE 0 END)
   - sum(CASE WHEN tl.from_location_id=b.location_id AND tl.from_warehouse_id=b.warehouse_id AND tl.from_quality_status_code=b.quality_status_code AND tl.from_inventory_status_code=b.inventory_status_code THEN tl.qty ELSE 0 END) s
   FROM inventory.inventory_transaction_line tl WHERE tl.lot_id IS NOT DISTINCT FROM b.lot_id AND tl.item_id=b.item_id) x ON true
 WHERE coalesce(x.s,0) <> b.on_hand_qty) q;
