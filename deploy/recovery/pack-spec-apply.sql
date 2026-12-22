-- 포장 규격표(QUY_CACH_DONG_GOI_2026.12.15, OA 시트) → 품목 확장 속성 (사용자 결정 2026-12-22).
--   자재 LOT 기본크기 = BOX 수량(0 이면 건드리지 않음), LOT 보관 단위 비었으면 EA
--   패키징 = BAG, LOT 당 패키징 수 = BOX ÷ BAG (BAG 0 이면 건드리지 않음)
--   유효기한(일) = 유효기간 환산, 그 품목은 선출 정책 FEFO (확정 QA #28). 无限期·0 은 건드리지 않음
--   대상은 원자재·부자재만. 이미 다른 값이 있어도 엑셀 값으로 바꾼다.
-- pack-spec-data.sql 뒤에 이어 붙여 실행. -v dry=1 이면 끝에서 되돌린다.
\set ON_ERROR_STOP on
\pset pager off
BEGIN;

CREATE TEMP TABLE want AS
SELECT i.item_id, s.code, s.bag, s.box,
       CASE s.exp WHEN '1 year' THEN 365 WHEN '1年' THEN 365 WHEN '2 year' THEN 730
                  WHEN '3 year' THEN 1095 WHEN '3.5 year' THEN 1278 WHEN '4 year' THEN 1460
                  WHEN '5 year' THEN 1825 WHEN '6 months' THEN 180 WHEN '3 month' THEN 90
                  WHEN '无限期' THEN NULL WHEN '0' THEN NULL
                  ELSE -1 END AS shelf
  FROM spec s
  JOIN mdm.item i ON i.item_code = s.code OR (length(s.code) = 9 AND i.item_code = '0' || s.code)
 WHERE i.item_type_code IN ('RAW_MATERIAL', 'SUBSIDIARY_MATERIAL');

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM want WHERE shelf = -1) THEN RAISE EXCEPTION '모르는 유효기간 표기가 있습니다'; END IF;
  IF EXISTS (SELECT item_id FROM want GROUP BY item_id HAVING count(*) > 1) THEN RAISE EXCEPTION '한 품목에 엑셀 행이 둘 이상 맞았습니다'; END IF;
  IF EXISTS (SELECT 1 FROM want WHERE bag > 0 AND (box = 0 OR box % bag <> 0)) THEN RAISE EXCEPTION 'BOX 가 BAG 으로 나누어떨어지지 않는 행이 있습니다'; END IF;
END $$;

\echo '== 대상 품목'
SELECT count(*) AS target_items FROM want;

CREATE TEMP TABLE changed AS
WITH u AS (SELECT (SELECT uom_id FROM mdm.uom WHERE uom_code = 'EA') ea, (SELECT uom_id FROM mdm.uom WHERE uom_code = 'BAG') bag),
nv AS (
  SELECT i.item_id,
         CASE WHEN w.box > 0 THEN COALESCE(i.default_lot_storage_uom_id, u.ea) ELSE i.default_lot_storage_uom_id END AS lot_uom,
         CASE WHEN w.box > 0 THEN w.box::numeric ELSE i.default_production_lot_size END AS lot_size,
         CASE WHEN w.bag > 0 THEN u.bag ELSE i.default_package_uom_id END AS pkg_uom,
         CASE WHEN w.bag > 0 THEN w.box / w.bag ELSE i.default_package_count END AS pkg_cnt,
         COALESCE(w.shelf, i.shelf_life_days) AS shelf,
         CASE WHEN COALESCE(w.shelf, i.shelf_life_days) IS NOT NULL THEN 'FEFO' ELSE i.fifo_policy_code END AS fifo,
         i.default_production_lot_size AS old_size, i.default_package_count AS old_cnt, i.shelf_life_days AS old_shelf,
         i.fifo_policy_code AS old_fifo
    FROM want w JOIN mdm.item i ON i.item_id = w.item_id CROSS JOIN u
)
SELECT nv.* FROM nv JOIN mdm.item i ON i.item_id = nv.item_id
 WHERE (nv.lot_uom, nv.lot_size, nv.pkg_uom, nv.pkg_cnt, nv.shelf, nv.fifo) IS DISTINCT FROM
       (i.default_lot_storage_uom_id, i.default_production_lot_size, i.default_package_uom_id,
        i.default_package_count, i.shelf_life_days, i.fifo_policy_code);

UPDATE mdm.item i
   SET default_lot_storage_uom_id = c.lot_uom, default_production_lot_size = c.lot_size,
       default_package_uom_id = c.pkg_uom, default_package_count = c.pkg_cnt,
       shelf_life_days = c.shelf, fifo_policy_code = c.fifo,
       updated_at = now(), updated_by = NULL, version_no = i.version_no + 1
  FROM changed c WHERE c.item_id = i.item_id;

\echo '== 바뀐 품목 수 (칸별)'
SELECT count(*) AS items,
       count(*) FILTER (WHERE old_size IS NULL AND lot_size IS NOT NULL) AS lot_size_new,
       count(*) FILTER (WHERE old_size IS NOT NULL AND old_size <> lot_size) AS lot_size_changed,
       count(*) FILTER (WHERE old_cnt IS NULL AND pkg_cnt IS NOT NULL) AS pkg_new,
       count(*) FILTER (WHERE old_cnt IS NOT NULL AND old_cnt <> pkg_cnt) AS pkg_changed,
       count(*) FILTER (WHERE old_shelf IS NULL AND shelf IS NOT NULL) AS shelf_new,
       count(*) FILTER (WHERE old_fifo <> fifo) AS fifo_changed
  FROM changed;
\echo '== 유효기한 분포'
SELECT shelf, count(*) FROM changed WHERE shelf IS NOT NULL GROUP BY 1 ORDER BY 1;
\echo '== 엑셀과 달랐던 품목'
SELECT w.code, c.old_size, c.lot_size, c.old_cnt, c.pkg_cnt FROM changed c JOIN want w USING (item_id)
 WHERE c.old_size IS NOT NULL AND c.old_size <> c.lot_size;

\echo '== 검사: 화면 저장 규칙 위반 (모두 0 이어야 함)'
SELECT count(*) FILTER (WHERE (default_package_uom_id IS NULL) <> (default_package_count IS NULL)) AS pair_broken,
       count(*) FILTER (WHERE default_package_count IS NOT NULL AND default_production_lot_size IS NOT NULL
                          AND (default_production_lot_size * 10) % default_package_count <> 0) AS not_divisible,
       count(*) FILTER (WHERE (shelf_life_days IS NOT NULL) <> (fifo_policy_code = 'FEFO')) AS fifo_mismatch
  FROM mdm.item WHERE item_id IN (SELECT item_id FROM want);
\echo '== 바꾼 뒤 엑셀 품목의 채움 상태'
SELECT count(*) AS total, count(default_production_lot_size) AS lot_size, count(default_package_uom_id) AS pkg, count(shelf_life_days) AS shelf
  FROM mdm.item WHERE item_id IN (SELECT item_id FROM want);

\if :{?dry}
\echo '== 시험 실행: 되돌림'
ROLLBACK;
\else
COMMIT;
\echo '== 반영 완료'
\endif
