SELECT transaction_type_code, source_document_type_code, count(*), min(business_date), max(business_date)
FROM inventory.inventory_transaction GROUP BY 1,2 ORDER BY 1,2;
SELECT 'plan' t, count(*) FROM planning.production_plan
UNION ALL SELECT 'wo', count(*) FROM production.work_order
UNION ALL SELECT 'wo since 12-29', count(*) FROM production.work_order WHERE created_at >= '2026-12-29'
UNION ALL SELECT 'putaway', count(*) FROM logistics.putaway_task
UNION ALL SELECT 'inv_count', count(*) FROM inventory.inventory_count
UNION ALL SELECT 'reservation', count(*) FROM inventory.inventory_reservation
UNION ALL SELECT 'lot', count(*) FROM trace.lot;
SELECT status_code, count(*) FROM planning.production_order GROUP BY 1;
