\pset pager off
\echo == A. 품목 AD9001-00041 의 LOT(최근 30)
SELECT l.lot_id, l.lot_no, l.lot_type_code, l.status_code, l.lifecycle_status_code AS life, l.source_type_code AS src, l.source_id,
       l.initial_qty, l.created_at AT TIME ZONE 'Asia/Seoul' AS created_kst
FROM trace.lot l JOIN mdm.item i ON i.item_id = l.item_id
WHERE i.item_code = 'AD9001-00041' ORDER BY l.lot_id DESC LIMIT 30;

\echo == B. 그 LOT 들의 재고 자리
SELECT l.lot_no, w.warehouse_code, w.warehouse_type_code AS wh_type, b.inventory_status_code AS inv, b.quality_status_code AS q, b.on_hand_qty, b.available_qty
FROM inventory.inventory_balance b JOIN trace.lot l ON l.lot_id = b.lot_id JOIN mdm.item i ON i.item_id = l.item_id
JOIN inventory.warehouse w ON w.warehouse_id = b.warehouse_id
WHERE i.item_code = 'AD9001-00041' AND b.on_hand_qty <> 0 ORDER BY l.lot_id DESC, w.warehouse_code LIMIT 40;

\echo == C. 사출 W/O 재공 자리 · 공장 재공창고
SELECT wo.work_order_id, wo.work_order_no, i.item_code, wo.in_process_location_id, wo.status_code, wo.released_at AT TIME ZONE 'Asia/Seoul' AS released_kst
FROM production.work_order wo JOIN mdm.item i ON i.item_id = wo.item_id WHERE wo.work_order_id IN (48,49,50,51,52) ORDER BY 1;
SELECT warehouse_id, warehouse_code, warehouse_name, warehouse_type_code, is_active FROM inventory.warehouse WHERE warehouse_type_code IN ('IN_PROCESS','PRODUCTION','PRODUCT') ORDER BY 1;

\echo == D. W/O 52(조립 야간) 투입 기록
SELECT mc.material_consumption_id, mc.occurred_at AT TIME ZONE 'Asia/Seoul' AS at_kst, i.item_code, l.lot_no, mc.input_qty, mc.status_code, mc.input_path_code
FROM production.material_consumption mc JOIN trace.lot l ON l.lot_id = mc.lot_id JOIN mdm.item i ON i.item_id = mc.item_id
WHERE mc.work_order_id = 52 ORDER BY 1 DESC LIMIT 20;
