\pset pager off
\echo == 창고 목록
SELECT warehouse_id, warehouse_code, warehouse_name, warehouse_type_code, handled_item_type_codes, is_active FROM mdm.warehouse ORDER BY 1;
\echo == 품목 유형 분포
SELECT item_type_code, count(*) FROM mdm.item GROUP BY 1 ORDER BY 1;
\echo == 품목 소속 정보 채움 정도
SELECT 'location_item' AS src, count(*) AS rows, count(DISTINCT item_id) AS items FROM mdm.location_item
UNION ALL SELECT 'putaway_rule(active)', count(*), count(DISTINCT item_id) FROM logistics.putaway_rule WHERE is_active
UNION ALL SELECT 'item_production_warehouse', count(*), count(DISTINCT item_id) FROM mdm.item_production_warehouse;
\echo == 창고별 위치 지정 품목 수 · 적치 규칙 품목 수
SELECT w.warehouse_code, (SELECT count(DISTINCT li.item_id) FROM mdm.location_item li JOIN mdm.location lo ON lo.location_id = li.location_id WHERE lo.warehouse_id = w.warehouse_id) AS loc_items,
       (SELECT count(DISTINCT pr.item_id) FROM logistics.putaway_rule pr WHERE pr.warehouse_id = w.warehouse_id AND pr.is_active) AS rule_items,
       (SELECT count(DISTINCT ipw.item_id) FROM mdm.item_production_warehouse ipw WHERE ipw.warehouse_id = w.warehouse_id) AS prod_items
FROM mdm.warehouse w ORDER BY 1;
\echo == LOT 상태 분포
SELECT lot_type_code, status_code, lifecycle_status_code, count(*), count(completed_at) AS completed FROM trace.lot GROUP BY 1,2,3 ORDER BY 1,2,3;
\echo == 열린 실사
SELECT inventory_count_id, inventory_count_no, warehouse_id, status_code, blind_count, created_at AT TIME ZONE 'Asia/Ho_Chi_Minh' FROM inventory.inventory_count ORDER BY 1 DESC LIMIT 5;
