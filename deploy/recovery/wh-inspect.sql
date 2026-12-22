-- 생산 창고 판정 확인(읽기만). 기준: plant_id 일치 · warehouse_type_code = 'PRODUCTION' · is_active
\pset pager off
\echo '== 공장'
SELECT plant_id, plant_code, plant_name, is_active FROM mdm.plant ORDER BY plant_id;
\echo '== 창고 (S5xx · 생산 이름 · 유형 PRODUCTION)'
SELECT w.warehouse_id, w.warehouse_code, w.warehouse_name, w.warehouse_type_code, w.is_active, w.plant_id, p.plant_code
  FROM mdm.warehouse w LEFT JOIN mdm.plant p ON p.plant_id = w.plant_id
 WHERE w.warehouse_code ILIKE 'S5%' OR w.warehouse_name ILIKE '%생산%' OR w.warehouse_type_code ILIKE '%PROD%'
 ORDER BY w.warehouse_id;
\echo '== 창고 유형 코드 분포'
SELECT warehouse_type_code, plant_id, is_active, count(*) FROM mdm.warehouse GROUP BY 1,2,3 ORDER BY 1,2;
\echo '== 창고 유형 공통코드'
SELECT g.group_code, c.code, c.code_name, c.is_active
  FROM mdm.code_value c JOIN mdm.code_group g ON g.code_group_id = c.code_group_id
 WHERE g.group_code ILIKE '%WAREHOUSE%' OR g.group_code ILIKE '%WH%' ORDER BY 1,2;
