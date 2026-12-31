SELECT 'production_plan' t, count(*) FROM planning.production_plan
UNION ALL SELECT 'work_order', count(*) FROM production.work_order
UNION ALL SELECT 'putaway_task', count(*) FROM logistics.putaway_task
UNION ALL SELECT 'material_issue_request', count(*) FROM logistics.material_issue_request
UNION ALL SELECT 'picking_order', count(*) FROM logistics.picking_order
UNION ALL SELECT 'goods_issue', count(*) FROM logistics.goods_issue
UNION ALL SELECT 'lot PRODUCTION', count(*) FROM trace.lot WHERE lot_type_code='PRODUCTION'
UNION ALL SELECT 'lot MATERIAL', count(*) FROM trace.lot WHERE lot_type_code='MATERIAL'
UNION ALL SELECT 'production_order', count(*) FROM planning.production_order
UNION ALL SELECT 'goods_receipt', count(*) FROM logistics.goods_receipt
UNION ALL SELECT 'inbound_receipt', count(*) FROM logistics.inbound_receipt
UNION ALL SELECT 'negative balance', count(*) FROM inventory.inventory_balance WHERE on_hand_qty<0;
SELECT transaction_type_code, count(*) FROM inventory.inventory_transaction GROUP BY 1 ORDER BY 1;
SELECT w.warehouse_type_code, count(DISTINCT b.lot_id) lots, sum(b.on_hand_qty) qty FROM inventory.inventory_balance b JOIN mdm.warehouse w USING(warehouse_id) WHERE b.on_hand_qty>0 GROUP BY 1 ORDER BY 1;
