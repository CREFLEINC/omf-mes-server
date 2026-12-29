-- PL11 사출기 73대의 톤수 · 모델명.
--
-- 근거: 고객 자료 「삼진비나 설비 이력 리스트」(Máy đúc)의 「압착력」 · 「model」. 「설비 리스트」와 값이 다른 설비도
-- 이력 리스트를 따른다(사용자 결정 2026-12-29 · 톤수는 29 · 30 · 36호기). 54호기 모델의 로마숫자 「Ⅴ」는 V 로 적는다.
--
-- 설비가 이미 있는 DB 에는 이 파일만, 새 DB 에는 mes-pl11-line-equipment-mold.sql 다음에 돌린다.
-- 빈 칸만 채운다 — 화면에서 고친 값은 덮지 않고, 두 번째 실행은 쓰기 0건이다. 화면에서 일부러 비운 값은 다시 채워진다.
--
-- 실행
--   SQL_FILE=seed/mes-pl11-injection-machine-spec.sql seed/load-mes-initial-data.sh --dry-run
--   SQL_FILE=seed/mes-pl11-injection-machine-spec.sql seed/load-mes-initial-data.sh

\set ON_ERROR_STOP on
\if :{?apply}
\else
\set apply false
\endif

BEGIN;

CREATE TEMP TABLE seed_machine_spec (
  equipment_code text PRIMARY KEY,
  tonnage int NOT NULL,
  model_name text NOT NULL
) ON COMMIT DROP;
INSERT INTO seed_machine_spec (equipment_code, tonnage, model_name)
VALUES
  ('OA-E01-2308-030', 120, 'VE1200III/300'),
  ('E-01-1611-021', 150, '650/150 TECHPRO'),
  ('E-01-1611-016', 150, '650/150 TECHPRO'),
  ('E-01-1611-017', 150, '650/150 TECHPRO'),
  ('E-01-1611-014', 150, '650/150 TECHPRO'),
  ('E-01-1611-020', 150, '650/150 TECHPRO'),
  ('E-01-1611-022', 150, '650/150 TECHPRO'),
  ('E-01-1611-023', 150, '650/150 TECHPRO'),
  ('E-01-1611-019', 150, '650/150 TECHPRO'),
  ('E-01-1611-015', 150, '650/150 TECHPRO'),
  ('OA-E01-2308-027', 120, 'VE1200III/300'),
  ('OA-E01-2308-028', 120, 'VE1200III/300'),
  ('E-01-2512-003', 60, 'MA600V130'),
  ('E-01-2512-004', 60, 'MA600V130'),
  ('OA-E01-2308-025', 60, 'MA600III/130ECO'),
  ('OA-E01-2308-026', 60, 'MA600III/130ECO'),
  ('E-01-2306-001', 60, 'FE60S'),
  ('E-01-2306-003', 60, 'FE60S'),
  ('E-01-2306-004', 60, 'FE60 - 130h'),
  ('OA-E01-2308-029', 120, 'VE1200III/300'),
  ('E-01-1611-011', 120, '200/120 TECHPRO'),
  ('E-01-1611-010', 120, '200/120 TECHPRO'),
  ('E-01-1803-008', 120, '200/120 TECHPRO'),
  ('E-01-1801-002', 170, 'NT II - 170'),
  ('E-01-1801-001', 170, 'NT II - 170'),
  ('E-01-1711-001', 170, 'NT II - 170'),
  ('E-01-1611-025', 300, '750/300 TECHPRO'),
  ('E-01-2605-002', 360, 'MA3600WM/380-380'),
  ('E-01-2605-003', 360, 'MA3600WM/380-380'),
  ('E-01-2605-005', 250, 'MA2500WM/280-280'),
  ('E-01-2605-006', 250, 'MA2500WM/280-280'),
  ('E01-2407-001', 250, 'MA2500WM/160-80'),
  ('E-01-2311-002', 250, 'MA2500WM/160-80'),
  ('E-01-2407-002', 250, 'MA2500WM/160-80'),
  ('E-01-2410-003', 250, 'MA2500WM/160-80'),
  ('E-01-2605-004', 360, 'MA3600WM/380-380'),
  ('E-01-2410-002', 360, 'MA3600WM/380-160'),
  ('E-01-2312-013', 360, 'MA3600WM/380-160'),
  ('E-01-2507-003', 360, 'MA3600WM/380-380'),
  ('E-01-2507-002', 360, 'MA3600WM/380-380'),
  ('E-01-2507-001', 360, 'MA3600WM/380-380'),
  ('OA-E01-2308-023', 200, 'MA2000III/750ECO'),
  ('OA-E01-2308-024', 200, 'MA2000III/750ECO'),
  ('E-01-2410-001', 280, 'TE280A5'),
  ('E-01-1908-002', 300, 'MA3000III/1550ECO'),
  ('E-01-1908-001', 300, 'MA3000III/1550ECO'),
  ('E-01-2503-003', 60, 'MA600V/130'),
  ('E-01-2503-004', 60, 'MA600V/130'),
  ('E-01-1908-003', 86, 'MA860/260G'),
  ('E-01-1908-004', 86, 'MA860/260G'),
  ('E-01-2512-001', 360, 'VE3600V-830H'),
  ('E-01-2512-002', 360, 'VE3600V-830H'),
  ('E-01-1801-003', 170, 'NT II - 170'),
  ('E-01-2509-005', 360, 'ZE3600V-830h'),
  ('E-01-2501-002', 1600, 'JU16000III/11500'),
  ('E-01-2008-001', 270, 'MA2700IIS/1000h'),
  ('E-01-2008-002', 270, 'MA2700IIS/1000h'),
  ('E-01-1802-001', 450, 'DL450S'),
  ('E-01-1802-002', 450, 'DL450S'),
  ('E-01-2105-001', 1080, 'JU10800III/6730'),
  ('E-01-2311-003', 450, 'DL450S'),
  ('E-01-2503-002', 1080, 'JU10800III/8950'),
  ('E-01-2311-001', 250, 'MA2500WM/160-80'),
  ('E-01-1707-006', 400, '1350/400 TECHPRO'),
  ('E-01-1807-002', 900, 'DUO2460/900'),
  ('E01-2410-004', 380, 'TB380G5'),
  ('E-01-1801-006', 120, '200/120 TECHPRO'),
  ('E-01-1803-004', 120, '200/120 TECHPRO'),
  ('E-01-1801-007', 120, '200/120 TECHPRO'),
  ('E-01-1611-013', 120, '200/120 TECHPRO'),
  ('E-01-1611-012', 120, '200/120 TECHPRO'),
  ('E-01-1807-003', 900, 'DUO2460/900'),
  ('E-01-1906-001', 50, 'JY 500ST');

-- version_no 를 올려야 이 값을 모르고 열어 둔 수정 화면이 저장할 때 충돌로 걸린다.
\echo 'OMF MES PL11 injection machine spec: 채운 설비 수'
WITH updated AS (
  UPDATE mdm.equipment e
     SET tonnage = coalesce(e.tonnage, s.tonnage),
         model_name = coalesce(e.model_name, s.model_name),
         version_no = e.version_no + 1
    FROM seed_machine_spec s, mdm.plant p
   WHERE p.plant_code = 'PL11' AND e.plant_id = p.plant_id AND e.equipment_code = s.equipment_code
     AND e.equipment_type_code = 'INJECTION_MOLDING'
     AND (e.tonnage IS NULL OR e.model_name IS NULL)
  RETURNING 1
)
SELECT count(*) AS updated FROM updated;

-- 파일과 다른 설비 — 화면에서 고친 값이거나, 이 DB 에 없거나 사출기가 아닌 코드다. 비어 있어야 정상이다.
SELECT s.equipment_code, s.tonnage AS seed_tonnage, e.tonnage, s.model_name AS seed_model, e.model_name, e.equipment_type_code
FROM seed_machine_spec s
LEFT JOIN (mdm.equipment e JOIN mdm.plant p ON p.plant_id = e.plant_id AND p.plant_code = 'PL11')
       ON e.equipment_code = s.equipment_code
WHERE e.tonnage IS DISTINCT FROM s.tonnage OR e.model_name IS DISTINCT FROM s.model_name
ORDER BY s.equipment_code;

\if :apply
COMMIT;
\echo 'OMF MES PL11 injection machine spec committed'
\else
ROLLBACK;
\echo 'OMF MES PL11 injection machine spec dry-run rolled back'
\endif
