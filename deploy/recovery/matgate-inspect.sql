SELECT 'production_plan' t, count(*) FROM planning.production_plan
UNION ALL SELECT 'production_order', count(*) FROM planning.production_order
UNION ALL SELECT 'work_order', count(*) FROM production.work_order
UNION ALL SELECT 'work_order by status', 0
UNION ALL SELECT 'production_result', count(*) FROM production.production_result
UNION ALL SELECT 'material_consumption', count(*) FROM production.material_consumption
UNION ALL SELECT 'material_return', count(*) FROM production.material_return
UNION ALL SELECT 'operation_handover', count(*) FROM production.operation_handover
UNION ALL SELECT 'material_issue_request', count(*) FROM logistics.material_issue_request
UNION ALL SELECT 'picking_order', count(*) FROM logistics.picking_order
UNION ALL SELECT 'goods_issue', count(*) FROM logistics.goods_issue
UNION ALL SELECT 'stock_transfer', count(*) FROM logistics.stock_transfer
UNION ALL SELECT 'shopfloor_receipt', count(*) FROM logistics.shopfloor_receipt
UNION ALL SELECT 'putaway_task', count(*) FROM logistics.putaway_task
UNION ALL SELECT 'putaway_task open', count(*) FROM logistics.putaway_task WHERE completed_at IS NULL
UNION ALL SELECT 'goods_receipt', count(*) FROM logistics.goods_receipt
UNION ALL SELECT 'inbound_receipt', count(*) FROM logistics.inbound_receipt
UNION ALL SELECT 'shipment', count(*) FROM logistics.shipment
UNION ALL SELECT 'inventory_transaction', count(*) FROM inventory.inventory_transaction
UNION ALL SELECT 'inventory_balance', count(*) FROM inventory.inventory_balance
UNION ALL SELECT 'inventory_count', count(*) FROM inventory.inventory_count
UNION ALL SELECT 'lot', count(*) FROM trace.lot
UNION ALL SELECT 'lot MATERIAL', count(*) FROM trace.lot WHERE lot_type_code='MATERIAL'
UNION ALL SELECT 'lot PRODUCTION', count(*) FROM trace.lot WHERE lot_type_code='PRODUCTION'
UNION ALL SELECT 'inspection_request', count(*) FROM quality.inspection_request;
SELECT status_code, count(*) FROM production.work_order GROUP BY 1 ORDER BY 1;
SELECT min(created_at), max(created_at) FROM production.work_order;
SELECT lot_type_code, count(*) FROM trace.lot GROUP BY 1;
