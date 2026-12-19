-- 부품사업부(PL11) 레진 품목 LOT 기본값 — 보관 단위 KG · 기본크기 1000 · 포장 BAG 40.
-- 사용자 결정 2026-12-19. 이미 만들어진 자재 LOT 은 바꾸지 않는다. P/O 몫 자동 생성부터 새 기본값을 쓴다.
--
-- 레진: 품목코드 0401… 또는 이름 RESIN…. ERP 그룹 ZZ400 은 OA 원자재까지 넓어 쓰지 않는다.
-- 다시 실행해도 이미 같은 값이면 건너뛴다.
--
-- 실행
--   SQL_FILE=seed/mes-resin-lot-default.sql seed/load-mes-initial-data.sh --dry-run
--   SQL_FILE=seed/mes-resin-lot-default.sql seed/load-mes-initial-data.sh

\set ON_ERROR_STOP on
\if :{?apply}
\else
\set apply false
\endif

\echo 'OMF MES resin LOT default: 원천 값·사전조건'
BEGIN;

INSERT INTO mdm.uom (uom_code, uom_name, decimal_scale) VALUES ('BAG', '봉지', 0)
ON CONFLICT (uom_code) DO NOTHING;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM mdm.uom WHERE uom_code = 'KG') THEN
    RAISE EXCEPTION '단위 KG 가 없어 레진 LOT 기본값을 넣을 수 없습니다.';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM mdm.item
    WHERE item_code LIKE '0401%' OR item_name ILIKE 'RESIN%'
  ) THEN
    RAISE EXCEPTION '레진 품목이 없어 LOT 기본값을 넣을 수 없습니다.';
  END IF;
END $$;

WITH unit AS (
  SELECT
    (SELECT uom_id FROM mdm.uom WHERE uom_code = 'KG') AS kg_id,
    (SELECT uom_id FROM mdm.uom WHERE uom_code = 'BAG') AS bag_id
), up AS (
  UPDATE mdm.item item
     SET default_lot_storage_uom_id  = unit.kg_id,
         default_production_lot_size = 1000,
         default_package_uom_id      = unit.bag_id,
         default_package_count       = 40,
         updated_by = NULL,
         version_no = item.version_no + 1
    FROM unit
   WHERE (item.item_code LIKE '0401%' OR item.item_name ILIKE 'RESIN%')
     AND (item.default_lot_storage_uom_id, item.default_production_lot_size,
          item.default_package_uom_id, item.default_package_count)
         IS DISTINCT FROM (unit.kg_id, 1000::numeric, unit.bag_id, 40)
  RETURNING item.item_code
)
SELECT (SELECT count(*) FROM mdm.item WHERE item_code LIKE '0401%' OR item_name ILIKE 'RESIN%') AS resin_items,
       count(*) AS updated
  FROM up;

\if :apply
COMMIT;
\echo 'OMF MES resin LOT default committed'
\else
ROLLBACK;
\echo 'OMF MES resin LOT default dry-run rolled back'
\endif
