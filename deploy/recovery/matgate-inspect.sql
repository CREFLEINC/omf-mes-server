SELECT CASE WHEN goods_receipt_line_id IS NOT NULL THEN 'goods_receipt' WHEN shopfloor_receipt_line_id IS NOT NULL THEN 'shopfloor_receipt' WHEN material_return_line_id IS NOT NULL THEN 'material_return' END src, status_code, count(*), min(created_at)::date, max(created_at)::date
FROM logistics.putaway_task GROUP BY 1,2 ORDER BY 1,2;
SELECT transaction_type_code, count(*) FROM inventory.inventory_transaction GROUP BY 1 ORDER BY 2 DESC;
SELECT min(created_at)::date, max(created_at)::date FROM trace.lot WHERE lot_type_code='MATERIAL';
SELECT count(*) FILTER (WHERE created_at::date < '2026-12-23') old_lots, count(*) FILTER (WHERE created_at::date >= '2026-12-23') new_lots FROM trace.lot WHERE lot_type_code='MATERIAL';
