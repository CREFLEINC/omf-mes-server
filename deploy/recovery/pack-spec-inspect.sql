-- 포장 규격표(QUY_CACH_DONG_GOI_2026.12.15, OA 시트) 와 품목 확장 속성 대조 — 읽기만.
-- pack-spec-data.sql 뒤에 이어 붙여 실행한다(임시 표 spec).
\pset pager off
CREATE TEMP TABLE m AS
SELECT s.*, i.item_id, i.item_code, i.item_type_code, i.is_active, i.lot_controlled,
       bu.uom_code AS base_uom, ls.uom_code AS lot_uom, i.default_production_lot_size AS lot_size,
       pu.uom_code AS pkg_uom, i.default_package_count AS pkg_cnt, i.shelf_life_days,
       i.mes_category_code
  FROM spec s
  LEFT JOIN mdm.item i ON i.item_code = s.code OR (length(s.code) = 9 AND i.item_code = '0' || s.code)
  LEFT JOIN mdm.uom bu ON bu.uom_id = i.base_uom_id
  LEFT JOIN mdm.uom ls ON ls.uom_id = i.default_lot_storage_uom_id
  LEFT JOIN mdm.uom pu ON pu.uom_id = i.default_package_uom_id;

\echo '== 1. 맞춘 결과'
SELECT count(*) AS rows, count(item_id) AS matched, count(*) FILTER (WHERE item_id IS NULL) AS unmatched,
       count(*) FILTER (WHERE item_code <> code) AS matched_with_zero
  FROM m;
SELECT code, pro FROM m WHERE item_id IS NULL ORDER BY code LIMIT 40;
\echo '== 2. 품목 유형 · 기본 단위 · 활성'
SELECT item_type_code, base_uom, is_active, count(*) FROM m WHERE item_id IS NOT NULL GROUP BY 1,2,3 ORDER BY 4 DESC;
\echo '== 3. 지금 채워진 정도'
SELECT count(*) FILTER (WHERE lot_size IS NULL) AS no_lot_size,
       count(*) FILTER (WHERE lot_uom IS NULL) AS no_lot_uom,
       count(*) FILTER (WHERE pkg_uom IS NULL) AS no_pkg,
       count(*) FILTER (WHERE shelf_life_days IS NULL) AS no_shelf,
       count(*) FILTER (WHERE lot_controlled) AS lot_controlled,
       count(*) AS total
  FROM m WHERE item_id IS NOT NULL;
\echo '== 4. 이미 값이 있는데 엑셀과 다른 것'
SELECT code, item_type_code, base_uom, lot_uom, lot_size, box, pkg_uom, pkg_cnt, bag,
       CASE WHEN bag > 0 THEN box / bag END AS want_cnt, shelf_life_days, exp
  FROM m
 WHERE item_id IS NOT NULL
   AND ((lot_size IS NOT NULL AND box > 0 AND lot_size <> box)
     OR (pkg_cnt IS NOT NULL AND bag > 0 AND pkg_cnt <> box / bag)
     OR (pkg_cnt IS NOT NULL AND bag = 0))
 ORDER BY code LIMIT 60;
\echo '== 4b. 이미 값이 있는 것 분포'
SELECT lot_uom, pkg_uom, count(*), count(*) FILTER (WHERE lot_size = box) AS same_size FROM m
 WHERE item_id IS NOT NULL AND (lot_size IS NOT NULL OR pkg_uom IS NOT NULL) GROUP BY 1,2;
\echo '== 5. 단위 목록'
SELECT uom_id, uom_code, uom_name, decimal_scale, is_active FROM mdm.uom ORDER BY uom_code;
\echo '== 6. 이 품목들의 단위 환산'
SELECT f.uom_code AS from_uom, t.uom_code AS to_uom, count(*)
  FROM mdm.item_uom_conversion c JOIN m ON m.item_id = c.item_id
  JOIN mdm.uom f ON f.uom_id = c.from_uom_id JOIN mdm.uom t ON t.uom_id = c.to_uom_id GROUP BY 1,2;
\echo '== 7. BOM 구성품으로 쓰이는 수'
SELECT count(DISTINCT m.item_id) FROM m JOIN planning.bom_component b ON b.component_item_id = m.item_id;
\echo '== 8. 전체 품목 중 유형별 채움'
SELECT item_type_code, count(*), count(default_production_lot_size) AS lot_size, count(default_package_uom_id) AS pkg, count(shelf_life_days) AS shelf
  FROM mdm.item GROUP BY 1 ORDER BY 2 DESC;
