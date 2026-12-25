\pset format unaligned
\echo == TASK_GROUPS (품목 · 창고별 대기 지시 수)
SELECT i.item_code, i.item_name, w.warehouse_code, w.warehouse_name, fl.location_code from_loc, COUNT(*) n, SUM(t.task_qty) qty,
       MIN(t.created_at) first_at, MAX(t.created_at) last_at
  FROM logistics.putaway_task t JOIN mdm.item i ON i.item_id = t.item_id
  JOIN mdm.location fl ON fl.location_id = t.from_location_id JOIN mdm.warehouse w ON w.warehouse_id = fl.warehouse_id
 WHERE t.status_code = 'PENDING' GROUP BY 1,2,3,4,5 ORDER BY 1;
\echo == ALLOWED (그 창고에서 품목을 보관 품목으로 건 맨 아래 위치)
SELECT DISTINCT i.item_code, w.warehouse_name, loc.location_code, loc.location_name, loc.alias_name
  FROM logistics.putaway_task t JOIN mdm.item i ON i.item_id = t.item_id
  JOIN mdm.location fl ON fl.location_id = t.from_location_id JOIN mdm.warehouse w ON w.warehouse_id = fl.warehouse_id
  JOIN mdm.location_item li ON li.item_id = t.item_id
  JOIN mdm.location loc ON loc.location_id = li.location_id AND loc.warehouse_id = w.warehouse_id AND loc.is_active
 WHERE t.status_code = 'PENDING'
   AND NOT EXISTS (SELECT 1 FROM mdm.location ch WHERE ch.parent_location_id = loc.location_id AND ch.is_active)
 ORDER BY 1,3;
\echo == ITEM_HELD_ANYWHERE (두 품목이 보관 품목으로 걸린 위치 전부)
SELECT i.item_code, w.warehouse_name, loc.location_code, loc.is_active,
       EXISTS (SELECT 1 FROM mdm.location ch WHERE ch.parent_location_id = loc.location_id AND ch.is_active) has_child
  FROM mdm.location_item li JOIN mdm.item i ON i.item_id = li.item_id
  JOIN mdm.location loc ON loc.location_id = li.location_id JOIN mdm.warehouse w ON w.warehouse_id = loc.warehouse_id
 WHERE i.item_code IN ('040101-00064','AD0509-00058') ORDER BY 1,2,3;
\echo == WAREHOUSE_DIVIDED (그 창고에 사람이 만든 켜진 위치 수)
SELECT w.warehouse_name, COUNT(*) FILTER (WHERE loc.system_role_code IS NULL AND loc.is_active) user_locs
  FROM mdm.warehouse w LEFT JOIN mdm.location loc ON loc.warehouse_id = w.warehouse_id
 WHERE w.warehouse_id IN (SELECT DISTINCT fl.warehouse_id FROM logistics.putaway_task t JOIN mdm.location fl ON fl.location_id = t.from_location_id WHERE t.status_code='PENDING')
 GROUP BY 1;
