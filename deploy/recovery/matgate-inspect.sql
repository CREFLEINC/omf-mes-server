\pset format unaligned
\echo == WO_LIKE
SELECT work_order_id, work_order_no, status_code, order_qty, updated_at FROM production.work_order
 WHERE work_order_no ILIKE '%9001%00041%' OR work_order_no ILIKE '%00041%' ORDER BY updated_at DESC LIMIT 15;
\echo == ITEM_LIKE
SELECT item_id, item_code, item_name FROM mdm.item WHERE item_code ILIKE '%ad9001%' LIMIT 10;
\echo == LOT_LIKE
SELECT lot_id, lot_no, lot_type_code FROM trace.lot WHERE lot_no ILIKE '%ad9001%00041%' LIMIT 10;
