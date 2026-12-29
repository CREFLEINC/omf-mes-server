-- PL11 생산라인 · 설비 · 금형 기준정보.
--
-- 근거: 고객 자료 「비나 제공/부품사업부/제조부문-mes자료」(2026-07-16~17)
--   · 설비: 「삼진비나 설비 리스트」 + 「설비 이력 리스트」(Máy đúc)를 합친 설비_마스터 92대
--   · 금형: ADT · OA · ESL · CAM DECO 「금형 타발수 _20260716」 4개를 합친 금형_마스터 1,045벌
--   · 조립 라인: 「공정 (Routing) 정보_20260717」의 ERP 작업장
-- 라인 구성은 사용자 결정(2026-12-11): 설비 이력 리스트의 「라인 위치」(A · B · C · D · UPER · OA)를
-- 작업구역으로 두고 사출기마다 하위 라인 하나. 조립은 ERP 작업장 4개를 라인으로.
-- 공정은 만들지 않는다 — 사출기는 이 DB 의 사출 공정에 잇는다(아래 seed_injection_process).
--
-- 운영 DB 에도 넣는 고객 기준정보다. 다시 실행해도 같은 결과다 — 코드가 이미 있으면 건드리지 않으므로
-- 두 번째 실행은 쓰기 0건이고, 화면에서 고친 값(이름 · Cavity · 소속 라인)을 덮지 않는다.
--
-- 넣지 않은 것
--   · 매각 설비 7대. 그중 49호기(DUO2460/900)는 자산코드가 OA 라인 77호기와 같다.
--   · 금형 77벌 — Code No 가 빈 73벌(ADT 49 · ESL 24), 코드와 차수가 같은 두 벌짜리 2쌍(KM14036 #1 · MW61-00021C 1).
--
-- 실행
--   SQL_FILE=seed/mes-pl11-line-equipment-mold.sql seed/load-mes-initial-data.sh --dry-run
--   SQL_FILE=seed/mes-pl11-line-equipment-mold.sql seed/load-mes-initial-data.sh

\set ON_ERROR_STOP on
\if :{?apply}
\else
\set apply false
\endif

\echo 'OMF MES PL11 line/equipment/mold seed: 원천 값·사전조건'
BEGIN;

-- ⚠ 사출 공정 — 환경마다 코드가 다르다(현장 WC110 · 개발 서버 INJ). 앞 순번부터 이 DB 에 있는 첫 코드를 쓴다.
-- 하나도 없으면 멈추고 이 DB 의 공정 목록을 보여 준다. 다른 코드면 여기에 더한다.
CREATE TEMP TABLE seed_injection_process (priority int PRIMARY KEY, process_code text NOT NULL) ON COMMIT DROP;
INSERT INTO seed_injection_process (priority, process_code)
VALUES
  (1, 'WC110'),
  (2, 'INJECTION'),
  (3, 'INJ');

-- 라인 — 작업구역 6 · 조립 4 · 사출기 하위 라인. 하위 라인 이름의 베트남어는 설비 이력 리스트의 「Máy số N」이다.
CREATE TEMP TABLE seed_line (
  line_code text PRIMARY KEY,
  line_name text NOT NULL,
  name_vi text,
  line_type_code text NOT NULL,
  parent_line_code text
) ON COMMIT DROP;
INSERT INTO seed_line (line_code, line_name, name_vi, line_type_code, parent_line_code)
VALUES
  ('LINE-A', 'A 라인', NULL, 'WORK_AREA', NULL),
  ('LINE-B', 'B 라인', NULL, 'WORK_AREA', NULL),
  ('LINE-C', 'C 라인', NULL, 'WORK_AREA', NULL),
  ('LINE-D', 'D 라인', NULL, 'WORK_AREA', NULL),
  ('LINE-UPER', 'UPER 라인', NULL, 'WORK_AREA', NULL),
  ('LINE-OA', 'OA 라인', NULL, 'WORK_AREA', NULL),
  ('WC200', 'ADT 조립', NULL, 'LINE', NULL),
  ('WC300', 'ESL 조립', NULL, 'LINE', NULL),
  ('WC800', 'CAM DECO 조립', NULL, 'LINE', NULL),
  ('WC910', 'ATM 조립', NULL, 'LINE', NULL),
  ('INJ-01', '사출 1호기', 'Máy số 1', 'LINE', 'LINE-A'),
  ('INJ-02', '사출 2호기', 'Máy số 2', 'LINE', 'LINE-A'),
  ('INJ-03', '사출 3호기', 'Máy số 3', 'LINE', 'LINE-A'),
  ('INJ-04', '사출 4호기', 'Máy số 4', 'LINE', 'LINE-A'),
  ('INJ-05', '사출 5호기', 'Máy số 5', 'LINE', 'LINE-A'),
  ('INJ-06', '사출 6호기', 'Máy số 6', 'LINE', 'LINE-A'),
  ('INJ-07', '사출 7호기', 'Máy số 7', 'LINE', 'LINE-A'),
  ('INJ-08', '사출 8호기', 'Máy số 8', 'LINE', 'LINE-A'),
  ('INJ-09', '사출 9호기', 'Máy số 9', 'LINE', 'LINE-A'),
  ('INJ-10', '사출 10호기', 'Máy số 10', 'LINE', 'LINE-A'),
  ('INJ-11', '사출 11호기', 'Máy số 11', 'LINE', 'LINE-A'),
  ('INJ-12', '사출 12호기', 'Máy số 12', 'LINE', 'LINE-A'),
  ('INJ-13', '사출 13호기', 'Máy số 13', 'LINE', 'LINE-A'),
  ('INJ-14', '사출 14호기', 'Máy số 14', 'LINE', 'LINE-A'),
  ('INJ-15', '사출 15호기', 'Máy số 15', 'LINE', 'LINE-A'),
  ('INJ-16', '사출 16호기', 'Máy số 16', 'LINE', 'LINE-A'),
  ('INJ-17', '사출 17호기', 'Máy số 17', 'LINE', 'LINE-A'),
  ('INJ-18', '사출 18호기', 'Máy số 18', 'LINE', 'LINE-A'),
  ('INJ-19', '사출 19호기', 'Máy số 19', 'LINE', 'LINE-A'),
  ('INJ-20', '사출 20호기', 'Máy số 20', 'LINE', 'LINE-UPER'),
  ('INJ-21', '사출 21호기', 'Máy số 21', 'LINE', 'LINE-UPER'),
  ('INJ-22', '사출 22호기', 'Máy số 22', 'LINE', 'LINE-UPER'),
  ('INJ-23', '사출 23호기', 'Máy số 23', 'LINE', 'LINE-UPER'),
  ('INJ-24', '사출 24호기', 'Máy số 24', 'LINE', 'LINE-UPER'),
  ('INJ-25', '사출 25호기', 'Máy số 25', 'LINE', 'LINE-UPER'),
  ('INJ-26', '사출 26호기', 'Máy số 26', 'LINE', 'LINE-UPER'),
  ('INJ-27', '사출 27호기', 'Máy số 27', 'LINE', 'LINE-B'),
  ('INJ-28', '사출 28호기', 'Máy số 28', 'LINE', 'LINE-B'),
  ('INJ-29', '사출 29호기', 'Máy số 29', 'LINE', 'LINE-B'),
  ('INJ-30', '사출 30호기', 'Máy số 30', 'LINE', 'LINE-B'),
  ('INJ-31', '사출 31호기', 'Máy số 31', 'LINE', 'LINE-B'),
  ('INJ-32', '사출 32호기', 'Máy số 32', 'LINE', 'LINE-B'),
  ('INJ-33', '사출 33호기', 'Máy số 33', 'LINE', 'LINE-B'),
  ('INJ-34', '사출 34호기', 'Máy số 34', 'LINE', 'LINE-B'),
  ('INJ-35', '사출 35호기', 'Máy số 35', 'LINE', 'LINE-B'),
  ('INJ-36', '사출 36호기', 'Máy số 36', 'LINE', 'LINE-B'),
  ('INJ-37', '사출 37호기', 'Máy số 37', 'LINE', 'LINE-B'),
  ('INJ-38', '사출 38호기', 'Máy số 38', 'LINE', 'LINE-B'),
  ('INJ-39', '사출 39호기', 'Máy số 39', 'LINE', 'LINE-B'),
  ('INJ-40', '사출 40호기', 'Máy số 40', 'LINE', 'LINE-B'),
  ('INJ-41', '사출 41호기', 'Máy số 41', 'LINE', 'LINE-B'),
  ('INJ-42', '사출 42호기', 'Máy số 42', 'LINE', 'LINE-C'),
  ('INJ-43', '사출 43호기', 'Máy số 43', 'LINE', 'LINE-C'),
  ('INJ-44', '사출 44호기', 'Máy số 44', 'LINE', 'LINE-C'),
  ('INJ-45', '사출 45호기', 'Máy số 45', 'LINE', 'LINE-C'),
  ('INJ-46', '사출 46호기', 'Máy số 46', 'LINE', 'LINE-C'),
  ('INJ-47', '사출 47호기', 'Máy số 47', 'LINE', 'LINE-C'),
  ('INJ-48', '사출 48호기', 'Máy số 48', 'LINE', 'LINE-C'),
  ('INJ-49', '사출 49호기', 'Máy số 49', 'LINE', 'LINE-C'),
  ('INJ-50', '사출 50호기', 'Máy số 50', 'LINE', 'LINE-C'),
  ('INJ-51', '사출 51호기', 'Máy số 51', 'LINE', 'LINE-C'),
  ('INJ-52', '사출 52호기', 'Máy số 52', 'LINE', 'LINE-C'),
  ('INJ-53', '사출 53호기', 'Máy số 53', 'LINE', 'LINE-C'),
  ('INJ-54', '사출 54호기', 'Máy số 54', 'LINE', 'LINE-C'),
  ('INJ-55', '사출 55호기', 'Máy số 55', 'LINE', 'LINE-C'),
  ('INJ-56', '사출 56호기', 'Máy số 56', 'LINE', 'LINE-C'),
  ('INJ-57', '사출 57호기', 'Máy số 57', 'LINE', 'LINE-D'),
  ('INJ-58', '사출 58호기', 'Máy số 58', 'LINE', 'LINE-D'),
  ('INJ-59', '사출 59호기', 'Máy số 59', 'LINE', 'LINE-D'),
  ('INJ-60', '사출 60호기', 'Máy số 60', 'LINE', 'LINE-D'),
  ('INJ-61', '사출 61호기', 'Máy số 61', 'LINE', 'LINE-D'),
  ('INJ-62', '사출 62호기', 'Máy số 62', 'LINE', 'LINE-D'),
  ('INJ-63', '사출 63호기', 'Máy số 63', 'LINE', 'LINE-D'),
  ('INJ-64', '사출 64호기', 'Máy số 64', 'LINE', 'LINE-D'),
  ('INJ-65', '사출 65호기', 'Máy số 65', 'LINE', 'LINE-D'),
  ('INJ-66', '사출 66호기', 'Máy số 66', 'LINE', 'LINE-D'),
  ('INJ-67', '사출 67호기', 'Máy số 67', 'LINE', 'LINE-D'),
  ('INJ-68', '사출 68호기', 'Máy số 68', 'LINE', 'LINE-D'),
  ('INJ-69', '사출 69호기', 'Máy số 69', 'LINE', 'LINE-D'),
  ('INJ-70', '사출 70호기', 'Máy số 70', 'LINE', 'LINE-D'),
  ('INJ-71', '사출 71호기', 'Máy số 71', 'LINE', 'LINE-D'),
  ('INJ-77', '사출 77호기', 'Máy số 77', 'LINE', 'LINE-OA'),
  ('INJ-78', '사출 78호기', 'Máy số 78', 'LINE', 'LINE-OA');

-- 설비 — 코드는 자산코드. 사출기는 자기 하위 라인에, 에어 프레스는 D 작업구역에 둔다.
-- 고장 프레스 6대(사용여부 「유휴」)는 라인 없이 사용 안 함으로 넣는다. 주석은 원본의 제조사 · 모델 · 형체력이다 —
-- 사출기의 톤수 · 모델명은 mes-pl11-injection-machine-spec.sql 이 넣는다.
CREATE TEMP TABLE seed_equipment (
  equipment_code text PRIMARY KEY,
  equipment_name text NOT NULL,
  name_vi text,
  equipment_type_code text NOT NULL,
  uses_injection_process boolean NOT NULL,
  line_code text,
  is_active boolean NOT NULL
) ON COMMIT DROP;
INSERT INTO seed_equipment (equipment_code, equipment_name, name_vi, equipment_type_code, uses_injection_process, line_code, is_active)
VALUES
  ('OA-E01-2308-030', '사출기 1호기', 'Máy số 1', 'INJECTION_MOLDING', true, 'INJ-01', true),  -- HAITIAN VE1200III/300 120t
  ('E-01-1611-021', '사출기 2호기', 'Máy số 2', 'INJECTION_MOLDING', true, 'INJ-02', true),  -- ENGEL 650/150 TECHPRO 150
  ('E-01-1611-016', '사출기 3호기', 'Máy số 3', 'INJECTION_MOLDING', true, 'INJ-03', true),  -- ENGEL 650/150 TECHPRO 150
  ('E-01-1611-017', '사출기 4호기', 'Máy số 4', 'INJECTION_MOLDING', true, 'INJ-04', true),  -- ENGEL 650/150 TECHPRO 150
  ('E-01-1611-014', '사출기 5호기', 'Máy số 5', 'INJECTION_MOLDING', true, 'INJ-05', true),  -- ENGEL 650/150 TECHPRO 150
  ('E-01-1611-020', '사출기 6호기', 'Máy số 6', 'INJECTION_MOLDING', true, 'INJ-06', true),  -- ENGEL 650/150 TECHPRO 150
  ('E-01-1611-022', '사출기 7호기', 'Máy số 7', 'INJECTION_MOLDING', true, 'INJ-07', true),  -- ENGEL 650/150 TECHPRO 150
  ('E-01-1611-023', '사출기 8호기', 'Máy số 8', 'INJECTION_MOLDING', true, 'INJ-08', true),  -- ENGEL 650/150 TECHPRO 150
  ('E-01-1611-019', '사출기 9호기', 'Máy số 9', 'INJECTION_MOLDING', true, 'INJ-09', true),  -- ENGEL 650/150 TECHPRO 150
  ('E-01-1611-015', '사출기 10호기', 'Máy số 10', 'INJECTION_MOLDING', true, 'INJ-10', true),  -- ENGEL 650/150 TECHPRO 150
  ('OA-E01-2308-027', '사출기 11호기', 'Máy số 11', 'INJECTION_MOLDING', true, 'INJ-11', true),  -- HAITIAN VE1200III/300 120t
  ('OA-E01-2308-028', '사출기 12호기', 'Máy số 12', 'INJECTION_MOLDING', true, 'INJ-12', true),  -- HAITIAN VE1200III/300 120t
  ('E-01-2512-003', '사출기 13호기', 'Máy số 13', 'INJECTION_MOLDING', true, 'INJ-13', true),  -- HAITIAN MA600V130 60t
  ('E-01-2512-004', '사출기 14호기', 'Máy số 14', 'INJECTION_MOLDING', true, 'INJ-14', true),  -- HAITIAN MA600V130 60t
  ('OA-E01-2308-025', '사출기 15호기', 'Máy số 15', 'INJECTION_MOLDING', true, 'INJ-15', true),  -- HAITIAN MA600III/130ECO 60t
  ('OA-E01-2308-026', '사출기 16호기', 'Máy số 16', 'INJECTION_MOLDING', true, 'INJ-16', true),  -- HAITIAN MA600III/130ECO 60t
  ('E-01-2306-001', '사출기 17호기', 'Máy số 17', 'INJECTION_MOLDING', true, 'INJ-17', true),  -- YIZUMI FE60S 60t
  ('E-01-2306-003', '사출기 18호기', 'Máy số 18', 'INJECTION_MOLDING', true, 'INJ-18', true),  -- YIZUMI FE60S 60t
  ('E-01-2306-004', '사출기 19호기', 'Máy số 19', 'INJECTION_MOLDING', true, 'INJ-19', true),  -- YIZUMI FE60 - 130h 60t
  ('OA-E01-2308-029', '사출기 20호기', 'Máy số 20', 'INJECTION_MOLDING', true, 'INJ-20', true),  -- HAITIAN VE1200III/300 120t
  ('E-01-1611-011', '사출기 21호기', 'Máy số 21', 'INJECTION_MOLDING', true, 'INJ-21', true),  -- ENGEL 200/120 TECHPRO 120
  ('E-01-1611-010', '사출기 22호기', 'Máy số 22', 'INJECTION_MOLDING', true, 'INJ-22', true),  -- ENGEL 200/120 TECHPRO 120
  ('E-01-1803-008', '사출기 23호기', 'Máy số 23', 'INJECTION_MOLDING', true, 'INJ-23', true),  -- ENGEL 200/120 TECHPRO 120
  ('E-01-1801-002', '사출기 24호기', 'Máy số 24', 'INJECTION_MOLDING', true, 'INJ-24', true),  -- WOOJIN NT II - 170 170t
  ('E-01-1801-001', '사출기 25호기', 'Máy số 25', 'INJECTION_MOLDING', true, 'INJ-25', true),  -- WOOJIN NT II - 170 170t
  ('E-01-1711-001', '사출기 26호기', 'Máy số 26', 'INJECTION_MOLDING', true, 'INJ-26', true),  -- WOOJIN NT II - 170 170t
  ('E-01-1611-025', '사출기 27호기', 'Máy số 27', 'INJECTION_MOLDING', true, 'INJ-27', true),  -- ENGEL 750/300 TECHPRO 300
  ('E-01-2605-002', '사출기 28호기', 'Máy số 28', 'INJECTION_MOLDING', true, 'INJ-28', true),  -- HAITIAN MA3600WM/380-380 360t
  ('E-01-2605-003', '사출기 29호기', 'Máy số 29', 'INJECTION_MOLDING', true, 'INJ-29', true),  -- HAITIAN MA3600WM/380-380 360t
  ('E-01-2605-005', '사출기 30호기', 'Máy số 30', 'INJECTION_MOLDING', true, 'INJ-30', true),  -- HAITIAN MA2500WM/280-280 250t
  ('E-01-2605-006', '사출기 31호기', 'Máy số 31', 'INJECTION_MOLDING', true, 'INJ-31', true),  -- HAITIAN MA2500WM/280-280 250t
  ('E01-2407-001', '사출기 32호기', 'Máy số 32', 'INJECTION_MOLDING', true, 'INJ-32', true),  -- HAITIAN MA2500WM/160-80 250t
  ('E-01-2311-002', '사출기 33호기', 'Máy số 33', 'INJECTION_MOLDING', true, 'INJ-33', true),  -- HAITIAN MA2500WM/160-80 250t
  ('E-01-2407-002', '사출기 34호기', 'Máy số 34', 'INJECTION_MOLDING', true, 'INJ-34', true),  -- HAITIAN MA2500WM/160-80 250t
  ('E-01-2410-003', '사출기 35호기', 'Máy số 35', 'INJECTION_MOLDING', true, 'INJ-35', true),  -- HAITIAN MA2500WM/160-80 250t
  ('E-01-2605-004', '사출기 36호기', 'Máy số 36', 'INJECTION_MOLDING', true, 'INJ-36', true),  -- HAITIAN MA3600WM/380-380 360t
  ('E-01-2410-002', '사출기 37호기', 'Máy số 37', 'INJECTION_MOLDING', true, 'INJ-37', true),  -- HAITIAN MA3600WM/380-160 360t
  ('E-01-2312-013', '사출기 38호기', 'Máy số 38', 'INJECTION_MOLDING', true, 'INJ-38', true),  -- HAITIAN MA3600WM/380-160 360t
  ('E-01-2507-003', '사출기 39호기', 'Máy số 39', 'INJECTION_MOLDING', true, 'INJ-39', true),  -- HAITIAN MA3600WM/380-380 360t
  ('E-01-2507-002', '사출기 40호기', 'Máy số 40', 'INJECTION_MOLDING', true, 'INJ-40', true),  -- HAITIAN MA3600WM/380-380 360t
  ('E-01-2507-001', '사출기 41호기', 'Máy số 41', 'INJECTION_MOLDING', true, 'INJ-41', true),  -- HAITIAN MA3600WM/380-380 360t
  ('OA-E01-2308-023', '사출기 42호기', 'Máy số 42', 'INJECTION_MOLDING', true, 'INJ-42', true),  -- HAITIAN MA2000III/750ECO 200
  ('OA-E01-2308-024', '사출기 43호기', 'Máy số 43', 'INJECTION_MOLDING', true, 'INJ-43', true),  -- HAITIAN MA2000III/750ECO 200
  ('E-01-2410-001', '사출기 44호기', 'Máy số 44', 'INJECTION_MOLDING', true, 'INJ-44', true),  -- WOOJIN TE280A5 280
  ('E-01-1908-002', '사출기 45호기', 'Máy số 45', 'INJECTION_MOLDING', true, 'INJ-45', true),  -- HAITHIEN MA3000III/1550ECO 300
  ('E-01-1908-001', '사출기 46호기', 'Máy số 46', 'INJECTION_MOLDING', true, 'INJ-46', true),  -- HAITHIEN MA3000III/1550ECO 300
  ('E-01-2503-003', '사출기 47호기', 'Máy số 47', 'INJECTION_MOLDING', true, 'INJ-47', true),  -- HAITHIEN MA600V/130 60t
  ('E-01-2503-004', '사출기 48호기', 'Máy số 48', 'INJECTION_MOLDING', true, 'INJ-48', true),  -- HAITHIEN MA600V/130 60t
  ('E-01-1908-003', '사출기 49호기', 'Máy số 49', 'INJECTION_MOLDING', true, 'INJ-49', true),  -- HAITHIEN MA860/260G 86
  ('E-01-1908-004', '사출기 50호기', 'Máy số 50', 'INJECTION_MOLDING', true, 'INJ-50', true),  -- HAITHIEN MA860/260G 86
  ('E-01-2512-001', '사출기 51호기', 'Máy số 51', 'INJECTION_MOLDING', true, 'INJ-51', true),  -- HAITHIEN VE3600V-830H 360T
  ('E-01-2512-002', '사출기 52호기', 'Máy số 52', 'INJECTION_MOLDING', true, 'INJ-52', true),  -- HAITHIEN VE3600V-830H 360T
  ('E-01-1801-003', '사출기 53호기', 'Máy số 53', 'INJECTION_MOLDING', true, 'INJ-53', true),  -- WOOJIN NT II - 170 170t
  ('E-01-2509-005', '사출기 54호기', 'Máy số 54', 'INJECTION_MOLDING', true, 'INJ-54', true),  -- HAITHIEN ZE3600Ⅴ-830h 360
  ('E-01-2501-002', '사출기 55호기', 'Máy số 55', 'INJECTION_MOLDING', true, 'INJ-55', true),  -- HAITHIEN JU16000III/11500 1600t
  ('E-01-2008-001', '사출기 56호기', 'Máy số 56', 'INJECTION_MOLDING', true, 'INJ-56', true),  -- HAITHIEN MA2700IIS/1000h 270t
  ('E-01-2008-002', '사출기 57호기', 'Máy số 57', 'INJECTION_MOLDING', true, 'INJ-57', true),  -- HAITHIEN MA2700IIS/1000h 270t
  ('E-01-1802-001', '사출기 58호기', 'Máy số 58', 'INJECTION_MOLDING', true, 'INJ-58', true),  -- WOOJIN DL450S 450t
  ('E-01-1802-002', '사출기 59호기', 'Máy số 59', 'INJECTION_MOLDING', true, 'INJ-59', true),  -- WOOJIN DL450S 450t
  ('E-01-2105-001', '사출기 60호기', 'Máy số 60', 'INJECTION_MOLDING', true, 'INJ-60', true),  -- HAITHIEN JU10800III/6730 1080t
  ('E-01-2311-003', '사출기 61호기', 'Máy số 61', 'INJECTION_MOLDING', true, 'INJ-61', true),  -- WOOJIN DL450S 450t
  ('E-01-2503-002', '사출기 62호기', 'Máy số 62', 'INJECTION_MOLDING', true, 'INJ-62', true),  -- HAITHIEN JU10800III/8950 1080t
  ('E-01-2311-001', '사출기 63호기', 'Máy số 63', 'INJECTION_MOLDING', true, 'INJ-63', true),  -- HAITIAN MA2500WM/160-80 250t
  ('E-01-1707-006', '사출기 64호기', 'Máy số 64', 'INJECTION_MOLDING', true, 'INJ-64', true),  -- ENGEL 1350/400 TECHPRO 400t
  ('E-01-1807-002', '사출기 65호기', 'Máy số 65', 'INJECTION_MOLDING', true, 'INJ-65', true),  -- ENGEL DUO2460/900 900
  ('E01-2410-004', '사출기 66호기', 'Máy số 66', 'INJECTION_MOLDING', true, 'INJ-66', true),  -- WOOJIN TB380G5 380
  ('E-01-1801-006', '사출기 67호기', 'Máy số 67', 'INJECTION_MOLDING', true, 'INJ-67', true),  -- ENGEL 200/120 TECHPRO 120
  ('E-01-1803-004', '사출기 68호기', 'Máy số 68', 'INJECTION_MOLDING', true, 'INJ-68', true),  -- ENGEL 200/120 TECHPRO 120
  ('E-01-1801-007', '사출기 69호기', 'Máy số 69', 'INJECTION_MOLDING', true, 'INJ-69', true),  -- ENGEL 200/120 TECHPRO 120
  ('E-01-1611-013', '사출기 70호기', 'Máy số 70', 'INJECTION_MOLDING', true, 'INJ-70', true),  -- ENGEL 200/120 TECHPRO 120
  ('E-01-1611-012', '사출기 71호기', 'Máy số 71', 'INJECTION_MOLDING', true, 'INJ-71', true),  -- ENGEL 200/120 TECHPRO 120
  ('E-01-1807-003', '사출기 77호기', 'Máy số 77', 'INJECTION_MOLDING', true, 'INJ-77', true),  -- ENGEL DUO2460/900 900
  ('E-01-1906-001', '사출기 78호기', 'Máy số 78', 'INJECTION_MOLDING', true, 'INJ-78', true),  -- Jae Yang JY 500ST 50
  ('OA-01-2309-001', '프레스 72호기', NULL, 'PRESS', false, 'LINE-D', true),  -- KOMI F2-TYPE 5t
  ('OA-01-2309-002', '프레스 73호기', NULL, 'PRESS', false, 'LINE-D', true),  -- KOMI F2-TYPE 5t
  ('OA-01-2309-003', '프레스 74호기', NULL, 'PRESS', false, 'LINE-D', true),  -- KOMI F2-TYPE 5t
  ('OA-01-2309-004', '프레스 75호기', NULL, 'PRESS', false, 'LINE-D', true),  -- KOMI F2-TYPE 5t
  ('OA-01-2309-005', '프레스 76호기', NULL, 'PRESS', false, 'LINE-D', true),  -- KOMI F2-TYPE 5t
  ('OA-01-2309-006', '프레스 77호기', NULL, 'PRESS', false, 'LINE-D', true),  -- KOMI F2-TYPE 5t
  ('OA-01-2310-001', '프레스 78호기', NULL, 'PRESS', false, NULL, false),  -- KOMI F2-TYPE 5t 고장
  ('OA-01-2310-002', '프레스 79호기', NULL, 'PRESS', false, NULL, false),  -- KOMI F2-TYPE 5t 고장
  ('OA-01-2310-003', '프레스 80호기', NULL, 'PRESS', false, NULL, false),  -- KOMI F2-TYPE 5t 고장
  ('OA-01-2310-004', '프레스 81호기', NULL, 'PRESS', false, NULL, false),  -- KOMI F2-TYPE 5t 고장
  ('OA-01-2310-005', '프레스 82호기', NULL, 'PRESS', false, NULL, false),  -- KOMI F2-TYPE 5t 고장
  ('OA-01-2310-006', '프레스 83호기', NULL, 'PRESS', false, NULL, false)  -- KOMI F2-TYPE 5t 고장
;

-- 금형 — 코드는 Code No. 한 코드에 여러 벌이면 「코드#차수」. Cavity 는 「N」 · 「1XN」을 수로 읽고,
-- 뜻이 애매한 8X8 · 2X1X4 는 1로 넣는다(사용자 결정 2026-12-11 · 화면에서 고친다).
-- 샷 수는 원본의 누적 타발수(2026-07-16 기준). 상태는 모두 운용 — 원본의 「폐기대상」은 폐기된 것이 아니라 그대로 둔다.
CREATE TEMP TABLE seed_mold (
  mold_code text PRIMARY KEY,
  mold_name text NOT NULL,
  cavity_count int NOT NULL,
  current_shot_count bigint NOT NULL
) ON COMMIT DROP;
INSERT INTO seed_mold (mold_code, mold_name, cavity_count, current_shot_count)
VALUES
  ('1611-249', 'A700 COVER CASE', 4, 0),
  ('1611-251', 'A700 BOTTOM CASE', 4, 0),
  ('21018', 'TA865 EU자사 UPPER', 4, 0),
  ('21019', 'TA865 EU자사 LOWER', 2, 0),
  ('21020', 'TA865 KR자사 LOWER', 2, 0),
  ('9087', 'TA800 US Lower', 4, 283707),
  ('9154', 'TA4510 WW UPPER', 8, 98093),
  ('9155', 'TA4510 EU LOWER', 4, 160288),
  ('9156', 'TA4510 KR LOWER', 4, 12581),
  ('9157', 'TA4510 BRZ LOWER', 4, 2788),
  ('9158', 'TA4510 AUS LOWER', 4, 4748),
  ('9159', 'TA4510 ARG LOWER', 4, 14505),
  ('9160', 'TA4510 UK UPPER', 8, 27132),
  ('9161', 'TA4510 UK LOWER', 4, 59025),
  ('9162', 'TA4510 UK G-PIN GUIDE', 8, 61487),
  ('9163', 'TA4510 WW Insualtor', 8, 118332),
  ('9246', 'TA865 WW UPPER', 8, 863962),
  ('9247', 'TA865 KR Lower', 4, 299593),
  ('9248', 'TA4510 ID UPPER', 8, 2763),
  ('9249', 'TA4510 ID LOWER', 4, 7463),
  ('9259', 'TA865 EU Lower', 4, 348859),
  ('9260', 'TA865 EU PIN MOLD', 8, 0),
  ('9261', 'TA865 BRZ Lower', 4, 25459),
  ('9262', 'TA865 UK Lower', 4, 126313),
  ('9270', 'TA865 ARG Lower', 4, 3448),
  ('9362', 'TA865 KR - 3P UPPER', 4, 354771),
  ('9363', 'TA865 KR - 3P PIN MOLD', 4, 311282),
  ('9364', 'TA865 KR - 3P Lower', 2, 340386),
  ('DHS14020', 'A20 BRZ Lower', 4, 277713),
  ('DSH 13051', 'A20 UK Lower', 4, 0),
  ('DSH13028 (A11)', 'A20 UK Lower', 4, 23970),
  ('DSH13072', 'A11/A20 UK UPPER', 8, 143660),
  ('DSH13087', 'A20 UK Lower', 4, 455),
  ('DSH14003', 'A11/A20 UK UPPER', 8, 250),
  ('DSH14028', 'TA200 CN Lower', 4, 236148),
  ('DSH17008', 'A20 KR Lower', 4, 1285028),
  ('F18DB643', 'TA300 US Lower', 4, 0),
  ('GW 1611-250', 'A700 BODY(US PLUG) CASE', 4, 0),
  ('HL-3101', 'TA800 UK UPPER', 8, 571159),
  ('HL-3102', 'TA800 UK Lower', 4, 71101),
  ('HL2965', 'A11/A20 WW UPPER', 16, 438307),
  ('KM 14060', 'TA200 EU Lower', 4, 2199181),
  ('KM 15145', 'TA300 UK Insualtor', 4, 0),
  ('KM 16152', 'TA600 AUS Lower', 4, 0),
  ('KM 16172', 'A20 BRZ Lower', 4, 0),
  ('KM 17147', 'TA200 공용 자재 G-PIN', 8, 2638749),
  ('KM13067', 'A20 ID Lower', 4, 0),
  ('KM13068', 'A20 ID UPPER', 4, 0),
  ('KM14008', 'TA200 UK G-pin Guide', 8, 845555),
  ('KM14009', 'TA200 공용 자재 G-PIN', 8, 31244),
  ('KM14035', 'A20 AUS Lower', 4, 956134),
  ('KM14037', 'A20 AUS Lower', 4, 813499),
  ('KM14038', 'A20 EU Lower', 4, 1266318),
  ('KM14042', 'TA200 US Lower', 4, 2227037),
  ('KM14044', 'A20 CN Lower', 4, 0),
  ('KM14048', 'A20 EU Lower', 4, 2902347),
  ('KM14052', 'A11/A20 WW UPPER', 8, 2201130),
  ('KM14053', 'TA200 KR Lower', 4, 1627850),
  ('KM14054', 'TA200 KR Lower', 4, 487271),
  ('KM15015', 'A20 ARG Lower', 4, 99709),
  ('KM15055', 'TA300 WW UPPER', 8, 186020),
  ('KM15056', 'TA300 EU Lower', 4, 103276),
  ('KM15058', 'TA300 US Lower', 4, 54074),
  ('KM15131', 'A11/A20 WW UPPER', 8, 1839647),
  ('KM15137', 'TA300 KR Lower', 4, 120100),
  ('KM15138', 'TA300 BRZ Lower', 4, 18745),
  ('KM15139', 'TA300 CN Lower', 4, 2483),
  ('KM15140', 'TA300 AUS Lower', 4, 24489),
  ('KM15141', 'TA300 ARG Lower', 4, 1266),
  ('KM15142', 'TA300 ID Lower', 4, 0),
  ('KM15143', 'TA300 UK Lower', 4, 97198),
  ('KM15144', 'TA300 UK UPPER', 8, 0),
  ('KM15147', 'A20 US Lower', 4, 1324157),
  ('KM15150', 'A20 EU Lower', 4, 1229482),
  ('KM16102', 'TA200 CN UPPER', 8, 443318),
  ('KM16136', 'A11/A20 WW UPPER', 8, 531913),
  ('KM16137', 'A11/A20 WW UPPER', 8, 2150889),
  ('KM16138', 'TA200 UK UPPER', 8, 2641633),
  ('KM16139', 'TA200 UK Lower', 4, 17177),
  ('KM16140', 'A20 UK Lower', 4, 631850),
  ('KM16142', 'A20 EU Lower', 4, 1088428),
  ('KM16144', 'TA600 CN Lower', 4, 0),
  ('KM16145', 'TA600 WW UPPER', 8, 1500),
  ('KM16146', 'TA600 EU Lower', 4, 0),
  ('KM16147', 'TA600 UK Lower', 4, 0),
  ('KM16148', 'TA600 UK UPPER', 8, 0),
  ('KM16149', 'A20 EU Lower', 4, 1917836),
  ('KM16150', 'TA600 BRZ Lower', 4, 687718),
  ('KM16151', 'TA600 US Lower', 4, 0),
  ('KM16153', 'TA600 ARG Lower', 4, 0),
  ('KM16154', 'TA600 ID UPPER', 8, 0),
  ('KM16155', 'TA600 ID Lower', 4, 0),
  ('KM16159', 'TA600 CN Lower', 4, 0),
  ('KM16161', 'A20 US Lower', 4, 157649),
  ('KM16162', 'A20 US Lower', 4, 6499),
  ('KM16163', 'TA200 EU Lower', 4, 2146197),
  ('KM16165', 'TA200 WW UPPER', 8, 2547748),
  ('KM16166', 'TA200 WW UPPER', 8, 4769025),
  ('KM16167', 'TA600 WW UPPER', 8, 0),
  ('KM16168', 'TA600 CN Lower', 4, 0),
  ('KM16173', 'TA200 KR Lower', 4, 873080),
  ('KM16174', 'TA200 AUS Lower', 4, 185114),
  ('KM17009', 'A11/A20 WW UPPER', 8, 1694611),
  ('KM17011', 'TA200 EU Lower', 4, 2791666),
  ('KM17163', 'TA200 UK G-pin Guide', 8, 350116),
  ('R18DB641', 'TA300 WW Insualtor', 4, 0),
  ('S18Q0342001', 'TA300 US Lower', 4, 5888),
  ('SM 17238', 'A20 UK Lower', 8, 0),
  ('SM 18026', 'TA300 AUS Lower', 4, 2179),
  ('SM 18031', 'TA300 WW UPPER', 8, 326727),
  ('SM 19067', 'TA800 CN Lower', 4, 133982),
  ('SM 21021', 'TA200 UK Lower', 4, 0),
  ('SM 21022', 'TA200 UK Lower', 4, 0),
  ('SM17139', 'TA200 UK Lower', 4, 489348),
  ('SM17140', 'TA200 UK Lower', 4, 1266770),
  ('SM17145', 'A11/A20 UK UPPER', 16, 0),
  ('SM17146', 'TA200 WW UPPER', 16, 620580),
  ('SM17224 HL-2895', 'TA200 EU Lower', 8, 373190),
  ('SM18024', 'TA300 EU Lower', 4, 120650),
  ('SM18025', 'TA300 US Lower', 4, 133442),
  ('SM18028', 'TA300 KR Lower', 4, 120710),
  ('SM18029', 'TA300 BRZ Lower', 4, 230),
  ('SM18030', 'TA300 UK Lower', 4, 52298),
  ('SM18032', 'TA300 UK UPPER', 8, 5790),
  ('SM19041', 'TA800 EU Lower', 4, 765091),
  ('SM19042', 'TA800 BRZ Lower', 4, 489750),
  ('SM19043', 'TA800 KR Lower', 4, 503746),
  ('SM19044', 'TA800 AUS Lower', 4, 434764),
  ('SM19045', 'TA800 ARG Lower', 4, 113884),
  ('SM19046', 'TA800 UK Lower', 4, 254190),
  ('SM19066', 'TA800 EU Lower', 4, 923856),
  ('SM19069', 'TA800 KR Lower', 4, 121204),
  ('SM200004', 'TA800 EU Lower', 4, 832810),
  ('SV 2203', 'A45 KR PORT LOWER', 4, 6272),
  ('SV-2210', 'TA65W KR - 3P UPPER', 8, 0),
  ('SV18076', 'TA800 UK Insualtor', 8, 168755),
  ('SV18079', 'TA800 UK G-pin Guide', 8, 229285),
  ('SV18088', 'TA800 UK Insualtor', 8, 702432),
  ('SV18094', 'TA800 UK G-PIN', 8, 128734),
  ('SW 9162', 'TA865 UK GPIN GUIDE', 8, 13321),
  ('SW 9263', 'TA865 UK G-PIN', 8, 117145),
  ('SW 9363', 'TA865 KR - 3P PIN MOLD', 4, 21105),
  ('SW 9598', 'TA4510 AUS COVER', 4, 4820),
  ('SW-9083', 'TA800 WW UPPER', 8, 2502791),
  ('SW-9084', 'TA800 UK Lower', 4, 126634),
  ('SW-9085', 'TA800 UK Lower', 4, 68605),
  ('SW-9109', 'TA800 UK Lower', 4, 100446),
  ('SW09032', 'TA200 WW UPPER', 8, 15480767),
  ('SW09033', 'TA200 WW UPPER', 8, 2590855),
  ('VHL 574', 'TA200 US Lower', 4, 639683),
  ('VHL - 566', 'TA200 EU Lower', 4, 469614),
  ('VHL - 572', 'TA200 CN Lower', 4, 433946),
  ('VHL -170', 'TA800 CN Lower', 4, 67847),
  ('VHL 127', 'A700 IND LOWER', 4, 0),
  ('VHL 128', 'A700 IND UPPER', 4, 0),
  ('VHL 213', 'TA200 UK UPPER', 8, 2049864),
  ('VHL 246', 'TA300 AUS Lower', 4, 9882),
  ('VHL 247', 'TA300 AUS UPPER', 4, 0),
  ('VHL 257', 'TA200 EU Lower', 4, 720393),
  ('VHL 447', 'TA200 EU Lower', 4, 320373),
  ('VHL 468', 'TA200 UK Lower', 4, 1008115),
  ('VHL 469', 'TA200 UK Lower', 4, 1135475),
  ('VHL 470', 'TA200 공용 자재 G-PIN', 8, 1283378),
  ('VHL 490', 'TA200 UK UPPER', 8, 863533),
  ('VHL 491', 'TA200 UK Lower', 4, 359844),
  ('VHL 573', 'TA200 CN UPPER', 8, 69194),
  ('VHL 575', 'TA200 EU Lower', 4, 328587),
  ('VHL 591', 'TA865 US LOWER', 4, 7417),
  ('VHL 599', 'TA865 US UPPER', 8, 7315),
  ('VHL 670', 'A200 UK G-PIN', 8, 88138),
  ('VHL 671', 'TA200 UK LOWER', 4, 54145),
  ('VHL-153', 'TA200 BRZ Lower', 4, 578066),
  ('VHL-166', 'TA200 ARG Lower', 4, 1009797),
  ('VHL-167', 'TA200 AUS Lower', 4, 670606),
  ('VHL-168', 'TA200 BRZ Lower', 4, 1069470),
  ('VHL-169', 'TA800 WW UPPER', 8, 1166604),
  ('VHL-171', 'TA800 EU Lower', 4, 537630),
  ('VHL-172', 'TA800 KR Lower', 4, 363019),
  ('VHL-174', 'TA800 ARG Lower', 4, 125333),
  ('VHL-175', 'TA800 AUS Lower', 4, 114950),
  ('VHL-176', 'TA800 US Lower', 4, 137457),
  ('VHL-191', 'TA200 EU Lower', 4, 1233829),
  ('VHL-192', 'TA200 EU Lower', 4, 0),
  ('VHL-193', 'TA200 EU Lower', 4, 0),
  ('VHL-204', 'TA200 UK Lower', 4, 841909),
  ('VHL-205', 'TA200 UK Lower', 4, 856409),
  ('VHL-207', 'TA200 EU Lower', 4, 1557711),
  ('VHL-235', 'TA200 EU Lower', 4, 1685120),
  ('VHL-243', 'TA800 AUS Lower', 4, 88466),
  ('VHL-245', 'TA800 WW UPPER', 8, 1040263),
  ('VHL-253', 'TA800 BRZ Lower', 4, 243856),
  ('VHL-260', 'TA200 UK Lower', 4, 0),
  ('VHL-269', 'TA800 WW UPPER', 16, 21152),
  ('VHL-445', 'TA800 WW UPPER', 8, 347953),
  ('VHL-483', 'TA200 EU Lower', 4, 546210),
  ('VHL-484', 'TA200 US Lower', 4, 1048888),
  ('VHL-485', 'TA200 KR Lower', 4, 986),
  ('VHL-488', 'TA200 ARG Lower', 4, 839221),
  ('VHL-501', 'TA200 EU Lower', 4, 0),
  ('VHL-506', 'TA200 US Lower', 4, 1254990),
  ('VHL-628', 'TA200 BRZ Lower', 4, 239433),
  ('VHL-629', 'TA200 BRZ Lower', 4, 343245),
  ('VHL189', 'TA200 WW UPPER', 8, 2258102),
  ('VHL432', 'TA800 UK UPPER', 8, 795773),
  ('VHL471', 'TA200 UK G-PIN GUIDE', 8, 2824557),
  ('VHL497', 'TA300 UK Insualtor', 2, 0),
  ('VHL605', 'TA865 KR - 3P Lower', 2, 79882),
  ('VHL652', 'A20 WW UPPER', 8, 70277),
  ('YR16029', 'TA200 CN UPPER', 16, 2267),
  ('0092060200', 'BUSH:Φ6:D-CUT FLANGE(0092 0602)', 1, 921776),
  ('0092060300', 'BUSH:Φ6:MOLD', 1, 333609),
  ('0092061200', 'BUSH:∮6:4L:D-CUT FLANGE', 1, 420908),
  ('1200164603', 'BUSH', 1, 46898),
  ('A2Y2890701', '押え部材', 1, 7103),
  ('A2Y2896201', 'SUPRESSOR (S512)', 1, 3646),
  ('A2Y2896300', 'SUPPORTER (S512)', 1, 4209),
  ('A2Y2896400', 'GUIDE (S512)', 1, 4922),
  ('A2Y2896900', 'LOWER EXIT GUIDE (S512)', 1, 2692),
  ('A2Y2900500', 'SPACER', 2, 19033),
  ('A3EP812000', '規制部材／１', 2, 67947),
  ('A3EP819801', 'アクチュエータ', 2, 81379),
  ('A3EP821600', '規制部材／３', 2, 86082),
  ('A3EP821800', 'カバー部材', 4, 86092),
  ('A3EP822812', 'A3EP822812 押さえ部材／１', 4, 673),
  ('A63G400400', 'Gear', 2, 2229),
  ('A63G400500', 'Light blocking Plate /1', 2, 2363),
  ('A63G401100', 'Cam', 2, 1795),
  ('A63G401700', 'Idling Gear /1', 2, 380),
  ('A63G401800', 'Rotation Gear /1', 2, 540),
  ('A63G403000', 'Worm wheel /2', 1, 2110),
  ('A63G403200', 'Cam/1', 2, 3578),
  ('A63G403900', 'Gear', 2, 3229),
  ('A63G404500', 'Pulley', 2, 1560),
  ('A63G404700', 'Gear', 2, 4354),
  ('A63G405500', 'Operation Lever', 2, 470),
  ('A63G406001', 'Holder', 1, 1854),
  ('A63G406100', 'Slide Part', 2, 914),
  ('A63G406300', 'Cover/Upper', 1, 1900),
  ('A63G406400', 'Cover/Lower', 1, 2141),
  ('A84G810002', 'ガイド／下', 1, 1316),
  ('A84G814701', 'カバー／奥', 1, 794),
  ('A84G819011', 'ガイド／上', 1, 1056),
  ('A84G819800', 'アクチュエータ', 2, 1436),
  ('A84G823200', 'ロック部材/3', 2, 377668),
  ('A84G825000', '取付け板（検紙センサー）', 1, 785),
  ('A84G835100', 'Cover / Front', 1, 1002),
  ('A87H700400', 'Slide Block/F', 2, 10211),
  ('A87H700500', 'Slide Block/R', 2, 11353),
  ('A87H701000', 'Gear /1', 2, 8406),
  ('A87H701100', 'Gear /2', 2, 7187),
  ('A87H701200', 'Pulley', 2, 9281),
  ('A87J810113', 'ガイド／下', 1, 182039),
  ('A87J810212', 'ガイド／上.', 1, 171821),
  ('A87J810312', 'ガイド／１ （上）', 1, 155802),
  ('A87J811100', 'ガイド／１', 1, 172718),
  ('A87J814600', 'カバー／前', 1, 149689),
  ('A87K810002', 'Guide/Lower', 1, 7029),
  ('A87K814702', 'Cover/Rear', 1, 183795),
  ('A87K819000', 'Cover/Upper', 1, 6533),
  ('A87K819202', 'Guide /1', 1, 6229),
  ('A87K819303', 'Guide /2', 1, 6290),
  ('A87K819801', 'Actuator', 2, 5653),
  ('A87K821001', 'Guide /1', 2, 173792),
  ('A87K821100', 'Regulating Part /2', 2, 5043),
  ('A87K822200', 'MountingPlate', 2, 167162),
  ('A87K822300', 'Rotation Guide', 2, 170027),
  ('AA08003401', 'BUSH:PHI 4', 1, 610459),
  ('ACU6830100', 'カバー／前', 1, 20034),
  ('F534101110', 'TOP TRAY EXIT COVER', 1, 131523),
  ('F534101201', 'LEFT BOTTOM COVER, LXK', 1, 449),
  ('F534101202', 'LEFT BOTTOM COVER', 1, 479),
  ('F534101606', 'FRONT INNER UPPER', 1, 753),
  ('F534101705', 'FRONT INNER LOWER', 1, 125830),
  ('F534101907', 'FRONT DOOR COVER', 1, 671),
  ('F534102805', 'TOP DOOR', 1, 34),
  ('F534103708', 'HARNESS PATH', 1, 129398),
  ('F534104306', 'FRONT DOOR IL SWITCH BASE', 1, 133772),
  ('F534104504', 'FRONT HARNESS PATH', 2, 147489),
  ('F534104704', 'DRAWER TRAY', 1, 278669),
  ('F534105103', 'DOOR SWITCH ACTUATOR', 2, 220),
  ('F534120102', 'TOP DOOR; A3EP WY2/WYC', 1, 830),
  ('F534120200', 'COVER, TOP; INNER', 1, 596),
  ('F534120304', 'REAR COVER; A3EP WY2/WYC', 1, 92771),
  ('F5341A1103', 'TOP TRAY EXIT COVER, LXK', 1, 1902),
  ('F5341A1200', 'LEFT BOTTOM COVER, LXK', 1, 1342),
  ('F5341A1600', 'FRONT INNER UPPER COVER, LXK', 1, 2136),
  ('F5341A1702', 'FRONT INNER LOWER COVER, LXK', 1, 516),
  ('F5341A1902', 'FRONT DOOR COVER, LXK', 1, 1632),
  ('F5341A2501', 'REAR COVER, LXK', 1, 401),
  ('F5341A2800', 'TOP DOOR, LXK', 1, 1836),
  ('F5341A4700', 'DRAWER TRAY, LXK', 1, 3148),
  ('F5341A4800', 'TOP TRAY, LXK', 1, 1050),
  ('F534230102', 'ROLLER:INNER Φ6:MAIN EXIT', 4, 476156),
  ('F534230201', 'PULLEY:S3M20TΦ6:FEED', 2, 644370),
  ('F534230405', 'GUIDE:JAM:SD', 1, 45054),
  ('F534230605', 'GUIDE:SD:EXIT', 2, 154146),
  ('F534230803', 'KNOB:ROLLER:JAM', 2, 187158),
  ('F534230902', 'GUIDE:MID:FEED', 1, 130091),
  ('F534231003', 'DIVERTER:FEED', 2, 149180),
  ('F534231101', 'CAM:DIVERTER:FEED', 2, 123385),
  ('F534231205', 'LEVER:CAM:DIVERTE', 2, 147281),
  ('F534231401', 'SPUR:CAM:BUFFER', 2, 137656),
  ('F534231512', 'GUIDE:JAM:TOP', 1, 151004),
  ('F534231602', 'ACTUATOR:TOP:EXIT', 2, 151950),
  ('F534232604', 'GUIDE:MAIN MID:EXIT', 2, 0),
  ('F534232703', 'ROLLER:INNER Φ6:IDLE', 4, 577033),
  ('F534232802', 'ROLLER:INNER Φ4:IDLE', 6, 1509659),
  ('F534232900', 'FLANGE:FEED', 1, 146438),
  ('F534233501', 'CAM:BUFFER:FEED', 2, 298679),
  ('F534233704', 'GUIDE:TOP:FEED', 1, 131266),
  ('F534233803', 'COVER:GUIDE TOP:FEED', 2, 128915),
  ('F534234000', 'PULLEY:S2M19T:DIVERTER', 2, 126512),
  ('F534234403', 'FLAG:DIVERTER:FEED', 2, 157569),
  ('F534234603', 'GUIDE:ENT REGIST:FEED', 1, 2849),
  ('F534234701', 'BUSH:OUTER:BUFFER', 4, 6045),
  ('F534235001', 'ROLLER:Φ8 ENT IDLE:FEED', 4, 582098),
  ('F534235202', 'BUSH:INNER:BUFFER', 2, 322184),
  ('F534235407', 'GUIDE:BUFFER:FEED.', 2, 149109),
  ('F534235603', 'GUIDE:EXIT SENSOR:FEED', 2, 143877),
  ('F534235800', 'CAM:BUFFER ADD:FEED', 2, 149126),
  ('F534236000', 'PULLEY:LEAD SCREW S2M15T:EF', 1, 124048),
  ('F534237402', 'HOLDER:SUPPORT LEAD SCREW:EF', 2, 144975),
  ('F534237601', 'DOUBLE PULLEY:S3M20T Φ8:FEED', 4, 330387),
  ('F534237800', 'FLANGE: Φ8:FEED', 1, 301007),
  ('F534239004', 'Guide Support TOP & Sensor Feed', 1, 122826),
  ('F5342A0802', 'KNOB:ROLLER:JAM, LXK', 2, 1720),
  ('F5342A4600', 'GUIDE:ENT REGIST:FEED, LXK', 1, 1389),
  ('F5342A4800', 'GUIDE:SUPPORT TOP&SENSOR:FEED, LXK', 1, 671),
  ('F534300202', 'MAIN PADDLE BASE:COM', 2, 428132),
  ('F534300503', 'H_GEAR:MAIN PADDLE DRIVE:M05Z56', 2, 152915),
  ('F534300802', 'PUSHER CAM:COM', 4, 668),
  ('F534301006', 'PUSHER ACTUATOR:COM', 2, 141435),
  ('F534301905', 'COMPILER CEILING:', 1, 927),
  ('F534302202', 'JOGGER MOVING BLOCK:COM', 2, 1140),
  ('F534302302', 'JOGGER MOVING BLOCK:COM', 2, 6690),
  ('F534302601', 'PULLEY:JOGF53GER DRIVE:S2M18T:S2M53T:COM', 2, 2724),
  ('F534302902', 'PULLEY:JOGGER IDLE:S2MT18:COM', 2, 299495),
  ('F534303003', 'FRONT PAPER BASE:COM', 1, 1615),
  ('F534303703', 'REAR PAPER BASE:COM', 1, 1548),
  ('F534304704', 'SAFETY GATE:COM', 1, 1219),
  ('F534305102', 'CURL SUPPRESSOR:MAIN:FRONT:COM', 2, 154901),
  ('F534305202', 'CURL SUPPRESSOR:MAIN:REAR:COM', 2, 164263),
  ('F534305402', 'DOUBLE GEAR:PADDLE DRIVING:S2M50T_M05 28', 2, 117741),
  ('F534309200', 'BLOCK:MOVING END FENCE:COM', 2, 278050),
  ('F5343A1900', 'COMPILER CEILING:COM, LXK', 1, 1738),
  ('F5343A4701', 'SAFETY GATE:COM, LXK', 1, 870),
  ('F534400102', 'PRE EJT SLIDER:EJT', 2, 145206),
  ('F534400300', 'EJT ROLLER:EJT', 2, 1242220),
  ('F534400501', 'PRE EJT ARM:EJT', 2, 113889),
  ('F534400703', 'PRE EJT COVER:EJT', 2, 148826),
  ('F534400801', 'TIMING PULLEY:S2M34T:PE WHEEL:EJT', 2, 132061),
  ('F534401803', 'PULLEY:PRE EJT DRIVE:S3M16T:EJT', 4, 157794),
  ('F534402008', 'PREEJTFRONTFRAME:EJT', 1, 154521),
  ('F534402106', 'PRE EJT REAR FRAME:EJT', 1, 150888),
  ('F534402504', 'PULLEY:REDUCTION:S3M12T40T:EJT', 2, 175079),
  ('F534402705', 'GRIP EJT FRONT INNER BELT FRAME:EJT', 2, 156954),
  ('F534402807', 'GRIP EJT REAR INNER BELT FRAME:EJT', 2, 153022),
  ('F534403300', 'PULLEY:EJT BELT IDLE:S2M26T:EJT', 1, 295134),
  ('F534403600', 'PULLEY:EJT BELT TENSION:S2M26T:EJT', 4, 327832),
  ('F534403807', 'EJT BELT HOLDER', 2, 331420),
  ('F534403905', 'FRONT OUTER BELT FRAME:EJT', 2, 153810),
  ('F534404103', 'REAR OUTER BELT FRAME:EJT', 2, 151581),
  ('F534404202', 'FRONT GRIP BASE:EJT', 2, 155641),
  ('F534404303', 'REAR GRIP BASE:EJT', 2, 156983),
  ('F534404400', 'VIRTUAL GRIP BASE:FRONT:EJT', 2, 500),
  ('F534404602', 'GRIP:EJT', 2, 307417),
  ('F534404700', 'GRIP ROLLER:EJT', 1, 305676),
  ('F534405007', 'GRIP EJT FRONT FRAME:EJT', 2, 152068),
  ('F534405109', 'GRIP EJT REAR FRAME:EJT', 2, 150757),
  ('F534405201', 'GRIP POSITION SENSING ACTUATOR:EJT', 2, 279331),
  ('F534406601', 'TIMING PULLEY:S3M20T:EJT', 4, 173439),
  ('F534407003', 'TIMING PULLEY:S3M10T44T:EJT', 2, 164487),
  ('F534407203', 'CURL SUPPRESSOR:CENTER:EJT', 2, 147848),
  ('F534407800', 'VIRTUAL GRIP BASE:REAR:EJT', 1, 580),
  ('F534408102', 'HUB:BELT:LOWER PADDLE:EJT', 2, 369182),
  ('F534408600', 'TIMING PULLEY:S2M17T:LOWER PADDLE:EJT', 4, 146641),
  ('F534408903', 'COVER:PAPER SENSOR:EJT', 2, 147010),
  ('F534409500', 'GRIP SUPPORT', 8, 302087),
  ('F534500209', 'STAPLE MOVING SLOT', 2, 1284),
  ('F534500500', 'STAPLE MOVING HOOK ROLLER', 1, 149496),
  ('F534500606', 'STAPLE MOVING FLANGE ROLLER', 4, 298091),
  ('F534500701', 'STAPLE MOVING ROLLER', 1, 256627),
  ('F534500804', 'STAPLE HARNESS DUCT', 2, 145843),
  ('F534500903', 'STAPLE MOVING LM BUSH', 2, 151494),
  ('F534501602', 'PULLY S2M_54T S3M_22T', 2, 127580),
  ('F534501704', 'BELT KNOB S3M_22T', 2, 0),
  ('F534501905', 'STAPLE COVER', 2, 195),
  ('F534502102', 'STAPLE ROLLER-Φ10', 1, 274497),
  ('F534504601', 'STAPLE MOVING GUIDE', 2, 250),
  ('F5345A1701', 'BELT KNOB S3M_22T, LXK', 2, 1328),
  ('F534600411', 'F534600410', 1, 130538),
  ('F534601201', 'STACKER BELT PULLEY', 2, 652895),
  ('F534601401', 'HELICAL GEAR Z24', 2, 137095),
  ('F534601500', 'STACKER LATCH', 2, 127678),
  ('F534601804', 'STACKER WORM WHEE', 2, 151626),
  ('F534601902', 'STACKER WORM GEAR', 2, 151381),
  ('F534602104', 'PULLEY T50 S2M', 2, 590),
  ('F534602604', 'BELT HOLDER S3M', 2, 320628),
  ('F534602803', 'MAIN TRAY', 1, 1122),
  ('F534602901', 'SCU RUBBER HOLDER', 2, 556719),
  ('F534603001', 'SCU HOLDER LINK', 2, 302692),
  ('F534603308', 'SHIELD LOWER', 1, 85362),
  ('F534604500', 'STACKER MOVE ROLLER', 2, 58932),
  ('F534604601', 'SCU RUBBER HOLDER LINK', 1, 278866),
  ('F534604802', 'SCU ACTUATOR LEVER REAR', 2, 156040),
  ('F534604902', 'SCU ACTUATOR LEVER FRONT', 2, 144360),
  ('F534605002', 'SCU SPUR GEAR', 2, 154546),
  ('F534605803', 'ACTUATOR:STACK', 2, 155326),
  ('F534606202', 'SCU SENSOR ACTUATOR', 2, 163675),
  ('F534606300', 'SCU DOUBLE GEAR', 2, 167113),
  ('F5346A0402', 'SHIELD STACKER, LXK', 1, 1819),
  ('F5346A2800', 'MAIN TRAY, LXK', 1, 2082),
  ('F5346A3302', 'SHIELD LOWER, LXK', 1, 0),
  ('F536101201', 'LEFT BOTTOM COVER', 1, 126492),
  ('F536104803', 'TOP TRAY', 1, 858),
  ('F536300800', 'PUSHER CAM 536:COM', 2, 139928),
  ('F536302402', 'FRONT JOGGER PLATE:536:COM', 1, 1910),
  ('F536303803', 'REAR JOGGER PLATE:536:COM', 1, 4383),
  ('F536339101', 'HOLDER COVERS', 2, 303142),
  ('F536502100', 'F536502100 STAPLE ROLLER Φ8.5, 5T', 1, 212108),
  ('F536531000', 'ACTUATOR:WIDE FLAT:STAPLE', 2, 155739),
  ('F536531201', 'CAM:WIDE FLAT:STAPLE', 2, 140820),
  ('F536531302', 'BKT:WIDE FLAT:STAPLE', 2, 144770),
  ('F536602100', 'PULLEY 70T S2M', 2, 132572),
  ('F537130209', 'TOP TRAY COVER', 1, 13743),
  ('F537132205', 'JS COVER', 1, 14272),
  ('F537133207', 'PI COVER', 1, 14166),
  ('F537134205', 'SUB TRAY', 1, 15252),
  ('F537230502', 'GUIDE:BUFF SENSOR:FEED', 2, 12634),
  ('F537230602', 'GUIDE:BUFF HINGE F:FEED', 2, 11999),
  ('F537230802', 'GUIDE:BUFF HINGE R:FEED', 2, 18792),
  ('F537230905', 'GUIDE:MID LOWER:FEED', 1, 13968),
  ('F537231100', 'CAM:MDIVT:FEED', 2, 12114),
  ('F537231401', 'SPUR:M08Z36 BUFF CAM:FEED', 2, 8024),
  ('F537231508', 'GUIDE:OPEN MAIN:FEED', 1, 14533),
  ('F537232202', 'GUIDE:SD RIGHT:FEED', 1, 14261),
  ('F537233500', 'CAM:BUFFER:FEED', 2, 38204),
  ('F537233704', 'GUIDE:TOP LOWER:FEED', 1, 13148),
  ('F537234605', 'GUIDE:ENT REGI LOWER:FEED', 1, 13364),
  ('F537234700', 'GUIDE:ENT ROLLER:FEED', 2, 617285),
  ('F537235405', 'GUIDE:BUFFER:FEED', 1, 14391),
  ('F537235602', 'GUIDE:ME SUPPORT SENSOR:FEED', 2, 14929),
  ('F537236401', 'CAM:T DIVT:FEED', 2, 10179),
  ('F537236601', 'PULLEY:DOUBLE S3M20T IDLE:FEED', 2, 14795),
  ('F537236701', 'PULLEY:DOUBLES3M15TIDLE:FEED', 2, 10341),
  ('F537236800', 'GEAR:M120T:FEED', 2, 9445),
  ('F537237004', 'HOLDER:TOP SENSOR & ACTUATOR:FEED', 2, 11581),
  ('F537237203', 'GUIDE:TOP UPPER:FEED', 1, 14877),
  ('F537237406', 'GUIDE:OPEN TOP:FEED', 1, 14933),
  ('F537237704', 'COVER:PITRANS:FEED', 1, 13681),
  ('F537237801', 'GUIDE:PI TRANS LOWER FIX:FEED', 1, 14312),
  ('F537238100', 'GEAR:BUFFTRANSM08Z23:FEED', 2, 10701),
  ('F537238200', 'GEAR PULLEY:BUFF TRANS M08Z23S3MZ20:FEED', 2, 11887),
  ('F537239402', 'HOLDER:MS SENSOR:FEED', 2, 8626),
  ('F537239600', 'FLANGE:PULLEY:FEED', 1, 12330),
  ('F537239802', 'PULLEY:S3M14TZU:FEED', 2, 12994),
  ('F537239901', 'PULLEY:56HBS3M15T:FEED', 2, 9119),
  ('F537330200', 'FLANGE:16T:PADDLE', 1, 91835),
  ('F537330400', 'PULLEY:S2M16TWING:PADDLE', 1, 45567),
  ('F537331100', 'HUB:LP IDLE ROLLER:PADDLE', 2, 10982),
  ('F537331201', 'ARM:LP IDLE ROLLER:PADDLE', 1, 13172),
  ('F537331402', 'PULLEY:PS ARM FLAG S2M24T:PADDLE', 2, 9284),
  ('F537332400', 'MPSHAFTPULLEYS2M16T', 1, 17730),
  ('F537332501', 'PULLEY:MP FLAG S2M16T S2M28T:PADDLE', 2, 11800),
  ('F537332700', 'PULLEY:LP MP ARM FLAG S2M33T:PADDLE', 2, 11959),
  ('F537333402', 'ARM:PUSHER F:PADDLE', 2, 14632),
  ('F537333602', 'ARM:PUSHER R:PADDLE', 2, 8340),
  ('F537336201', 'TIMINGPULLEYS2M16T', 1, 43270),
  ('F537336300', 'TIMING PULLEY S2M16T S2M24T', 2, 20302),
  ('F537336400', 'FLANGEΦ5Φ121T', 1, 66333),
  ('F537338102', 'PLATE:CURL SUPPRESSOR F:PADDLE', 1, 12464),
  ('F537338201', 'PLATE:CURL SUPPRESSOR R:PADDLE', 2, 17334),
  ('F537338403', 'COVER:GUIDE:PADDLE', 1, 13409),
  ('F537430107', 'PEFRONTFRAME', 1, 16960),
  ('F537430206', 'PE REAR FRAME', 1, 15655),
  ('F537431100', 'PE BLOCK', 2, 13481),
  ('F537431200', 'PE CURL SUPPRESSOR', 2, 11428),
  ('F537431300', 'PE CRANK ARM', 2, 13694),
  ('F537431503', 'PE BLOCK COVER', 2, 10248),
  ('F537431602', 'PE WHEEL PULLEY S2M45T', 2, 11403),
  ('F537431700', 'PE TE GUIDE', 2, 9402),
  ('F537432102', 'LPHUBPULLEYS2M17T', 2, 10265),
  ('F537432200', 'LPHUB', 2, 18985),
  ('F537432300', 'MOLDBUSHΦ3', 1, 33351),
  ('F537433100', 'SPURGEARM0.5Z16', 2, 35569),
  ('F537433200', 'SPURGEARM0.5Z28', 2, 15160),
  ('F537433301', 'SPUR GEAR PULLEY M0.5Z23 S2M26T', 2, 14877),
  ('F537433401', 'TIMINGPULLEYS2M22TS3M16T', 2, 10042),
  ('F537433501', 'EXTENSION TRAY', 2, 16643),
  ('F537434104', 'GE F INNER FRAME', 2, 13169),
  ('F537434204', 'GE F OUTER FRAME', 2, 8705),
  ('F537434302', 'F GRIP BASE', 2, 12040),
  ('F537434505', 'F GRIP FRAME', 1, 6325),
  ('F537435104', 'GE R INNER FRAME', 2, 12990),
  ('F537435203', 'GE R OUTER FRAME', 2, 14385),
  ('F537435301', 'R GRIP BASE', 2, 9473),
  ('F537435506', 'R GRIP FRAME:540', 1, 6202),
  ('F537436401', 'GRIP', 2, 28514),
  ('F537436501', 'GRIPSUPPORTER', 2, 20314),
  ('F537437101', 'EJT MTR ENCODER', 2, 309334),
  ('F537530401', 'DOUBLE PULLEY:S2M44-S3M22:STAPLER', 2, 8773),
  ('F537530502', 'PULLEY:S2M18:STAPLER', 2, 11395),
  ('F537630100', 'SPUR RATCH GEAR', 2, 11607),
  ('F537630200', 'GS4SPURGEAR', 2, 10904),
  ('F537630300', 'IDLE ROLLER:MAIN TRAY:STACKER', 2, 26569),
  ('F537630708', 'TOP SHIELD', 1, 15038),
  ('F537630806', 'BOTTOM SHIELD 2K', 1, 9110),
  ('F537630911', 'BOTTOM SHIELD 3K', 1, 5730),
  ('F537631001', 'BODY:SCU F:STACKER', 2, 11721),
  ('F537631101', 'BODY:SCU R:STACKER', 2, 10170),
  ('F537631200', 'LINK:SCU:STACKER', 2, 23072),
  ('F537631302', 'SCUACTUATORFRONT', 2, 11647),
  ('F537631402', 'SCUACTUATORREAR', 2, 12604),
  ('F537631502', 'PULLEY:MOTOR BOX:STACKER', 2, 11079),
  ('F537631600', 'GEARBOXPULLEY:WORMSHAFT', 2, 10412),
  ('F537631701', 'SD おさえ (A2Y28938)', 1, 8898),
  ('F537631800', 'ACTUATOR:EMPTY:STACKER', 2, 297614),
  ('F537632000', 'FINGER:SCU:STACKER', 2, 22571),
  ('F539101607', 'FRONT INNER UPPER COVER', 1, 128815),
  ('F539104802', 'TOP TRAY', 1, 125155),
  ('F539105102', 'DOOR SWITCH ACTUATOR.', 4, 154915),
  ('F539120103', 'TOP DOOR; FS-539', 1, 129546),
  ('F539131905', 'FRONT DOOR UPPER', 1, 128658),
  ('F539132007', 'FRONT DOOR LOWER', 1, 112574),
  ('F539135102', 'ACTUATOR FD MANUAL STAPLE', 2, 147576),
  ('F539135202', 'ACTUATOR CD MANUAL STAPLE', 2, 164012),
  ('F539135301', 'ACTUATOR SNR MANUAL STAPLE', 2, 134180),
  ('F539135402', 'HOLDER ACTUATOR ASSY MANUAL STAPLE', 2, 146859),
  ('F539135504', 'COVER LED', 2, 155864),
  ('F539136001', 'ACTUATOR:LOCK:STAPLE', 2, 131407),
  ('F539136103', 'COVER:ACTUATOR:LOCK:STAPLE', 1, 147277),
  ('F539139101', 'IL SENSOR ACTUATOR', 4, 132362),
  ('F539231004', 'COVER:ACTUATOR:TOP', 2, 144417),
  ('F539231102', 'ACTUATOR:TOP', 2, 159745),
  ('F539232603', 'GUIDE:MAIN MID:EXIT', 1, 124256),
  ('F539234603', 'GUIDE:ENT UPPER REGIST:FEED', 1, 127543),
  ('F539234702', 'GUIDE:ENT LOWER REGIST:FEED', 1, 127191),
  ('F539301903', 'COMPILER CEILING:COM', 1, 127854),
  ('F539302201', 'FRONT JOGGER MOVING BLOCK:COM', 2, 145175),
  ('F539302302', 'FRONT JOGGER BASE:COM', 2, 140678),
  ('F539302404', 'FRONT JOGGER PLATE:539:COM', 2, 151147),
  ('F539302601', 'PULLEY:JOGGER DRIVE:S2M18T:S2M53T:COM', 2, 264897),
  ('F539303002', 'FRONT PAPER BASE:COM', 1, 143077),
  ('F539303702', 'REAR PAPER BASE:COM', 1, 152386),
  ('F539303804', 'REAR JOGGER PLATE:539:COM', 2, 148177),
  ('F539336301', 'REAR JOGGER BASE:COM', 2, 147061),
  ('F539403001', 'GE DRIVEN PULLEY:S2M26T:EJT', 1, 285551),
  ('F539403100', 'GE DRIVEN GEAR PULLEY:M0.5Z26:S2M26T:EJT', 4, 266336),
  ('F539403201', 'GE DRIVING GEAR:M0.5Z26:EJT', 4, 272354),
  ('F539404401', 'VIRTUAL GRIP BASE:FRONT:EJT.', 4, 95317),
  ('F539407801', 'VIRTUAL GRIP BASE:REAR:EJT.', 4, 133690),
  ('F539433100', 'GE TRANS GEAR:M0.5Z29:EJT', 4, 280378),
  ('F539439100', 'PE TE GUIDE', 2, 145911),
  ('F539501803', 'BELT KNOB S3M_22T', 2, 152864),
  ('F539501902', 'STAPLER COVER.', 2, 144263),
  ('F539504600', 'STAPLE MOVING GUIDE', 2, 134987),
  ('F539530203', 'STAPLE MOVING SLOT', 1, 24229),
  ('F539530204', 'STAPLE MOVING SLOT', 1, 102299),
  ('F539531000', 'ACTUATOR:CART REP', 2, 151516),
  ('F539531305', 'CASE:ACTUATOR:CART REP', 2, 140735),
  ('F539532201', 'CAM:FRONT:STAPLER', 2, 140658),
  ('F539535100', 'ROLLER:MANUAL', 1, 2805),
  ('F539602803', 'MAIN TRAY', 1, 122020),
  ('F539604500', 'STACKER MOVE ROLLER 2', 4, 634288),
  ('F540131203', 'TOP COVER', 1, 16293),
  ('F540135204', 'FRONT INNER UPPER COVER', 1, 13591),
  ('F540135402', 'HOLDER ACTUATOR MANUAL STAPLE', 1, 13780),
  ('F540135604', 'FRONT INNER LOWER COVER', 1, 15872),
  ('F540136207', 'FRONT DOOR LOWER', 1, 11232),
  ('F540136405', 'FRONT DOOR UPPER', 1, 16534),
  ('F540137205', 'REAR COVER', 1, 8265),
  ('F540137703', 'LED COVER', 2, 13210),
  ('F540139402', 'RU CONNECTOR COVER', 1, 14770),
  ('F540139602', 'HARNESS GUIDE', 1, 14619),
  ('F540230403', 'GUIDE:JAM SD:FEED', 1, 8304),
  ('F540232603', 'GUIDE:OPEN BUFF TRANS LOWER:FEED', 1, 13813),
  ('F540238802', 'KNOB:ZU OPEN GUIDE:FEED', 2, 14532),
  ('F540331300', 'CAM:LP ARM:PADDLE', 2, 12414),
  ('F540332101', 'HUB:MP:PADDLE', 2, 20707),
  ('F540332203', 'ARM:MP F:PADDLE', 1, 11990),
  ('F540332303', 'ARM:MP R:PADDLE', 1, 18233),
  ('F540332600', 'CAM:MP ARM:PADDLE', 2, 18308),
  ('F540333000', 'CAM:S2M16T PUSHER F:PADDLE', 2, 5919),
  ('F540333200', 'CAM:S2M16T PUSHER R:PADDLE', 2, 6277),
  ('F540334201', 'F TMP BLOCK', 2, 10705),
  ('F540334303', 'F TMP BASE', 1, 10633),
  ('F540334503', 'F TMP TRAY', 2, 14315),
  ('F540335201', 'R TMP BLOCK', 2, 10615),
  ('F540335303', 'R TMP BASE', 1, 17431),
  ('F540335503', 'R TMP TRAY', 2, 13568),
  ('F540337101', 'FD STOPPER BLOCK', 2, 22071),
  ('F540338101', 'F TMP SUPORT', 2, 12460),
  ('F540338601', 'PRESSOR:F BUCKLE:PADDLE', 2, 24276),
  ('F540339100', 'TMP IDLE ROLLER', 1, 28244),
  ('F540339500', 'TIMING PULLEY S2M18T S2M28T', 2, 23383),
  ('F540434401', 'F VIRTUAL GRIP BASE', 4, 5998),
  ('F540434500', 'F GRIP FRAME', 1, 11276),
  ('F540435401', 'R VITUAL GRIP BASE', 3, 4015),
  ('F540435500', 'R GRIP FRAME:540', 1, 9914),
  ('F540436102', 'GE DRIVE GEAR PULLEY M0.5Z28 S2M28T', 2, 20165),
  ('F540436200', 'GE DRIVEN PULLEY S2M28T', 1, 30489),
  ('F540436301', 'GE DRIVING GEAR M0.5Z28', 2, 22210),
  ('F540436700', 'GE TRANS GEAR M0.5Z43', 2, 14076),
  ('F540439000', 'GRIP POSITION SENSING ACTUATOR:EJT:540', 2, 5099),
  ('F540530106', 'SLOT:STAPLER', 1, 13873),
  ('F540530201', 'VERTICAL ROLLER', 1, 42889),
  ('F540530301', 'HARNESS DUCT', 2, 14517),
  ('F540530601', 'REAR CAM:ROTATE:STAPLER', 2, 9593),
  ('F540531001', 'KNOB', 2, 4055),
  ('F540531201', 'FRONT CAM:ROTATE:STAPLER', 2, 10256),
  ('F540532200', 'FRONT RAIL EXTENTION', 1, 11277),
  ('F540532600', 'REAR RAIL EXTENTION', 2, 11946),
  ('F540533903', 'LINIER BUSH', 1, 12317),
  ('F540534003', 'KNOB STOPPER', 1, 12509),
  ('F540534104', 'KNOB STOPPER COVER', 1, 13666),
  ('F540538005', 'STAPLER COVER', 1, 14045),
  ('F540539001', 'HARNESS DUCT COVER', 2, 7836),
  ('F540539802', 'REAR 45D CHECK SENSOR ACTUATOR', 2, 10419),
  ('F540539900', 'FRONT 45D CHECK SENSOR ACTUATOR', 2, 11982),
  ('F540620302', 'BKT:SCU SENSOR F:STACKER', 1, 9478),
  ('F540620402', 'BKT:SCU SENSOR R:STACKER', 1, 11868),
  ('F540633003', 'HOLDER:MID FULL SNR:STACKER', 2, 165758),
  ('S511101000', 'ROLLER:CLICK:SD', 1, 44828),
  ('S511101105', 'BKT:JYABARA:SD', 1, 109591),
  ('S511101703', 'BKT:GUIDE:M/H', 1, 57059),
  ('S511101907', 'COVER:FRONT:SD', 1, 53252),
  ('S511102103', 'FRAME:LEG:SD SUPPORT', 1, 43910),
  ('S511102202', 'CAM:ROTATE:BOOKLET TRAY', 2, 41151),
  ('S511107103', 'COVER:EDGE:REAR FRAME:SD', 2, 53449),
  ('S5111A1900', 'COVER:FRONT:SD, LXK', 1, 2215),
  ('S511200206', 'GUIDE:JAM:CLEAR:UPPER:SD', 1, 51855),
  ('S511201102', 'ACTUATOR:FEED:SD', 2, 45800),
  ('S511201205', 'GUIDE:PRESS:UPPER:SD', 1, 56640),
  ('S511201306', 'GUIDE:EXIT:LOWER:SD', 1, 53662),
  ('S511201501', 'ACTUATOR:PRESS:SD', 2, 54772),
  ('S511201607', 'GUIDE:JAM CLEAR:LOWER:SD', 1, 55010),
  ('S511201702', 'GUIDE:SUPPORT:FRONT:SD', 1, 60356),
  ('S511202200', 'S GEAR:DOUBLE:M0.5Z88/M0.8Z16', 2, 48652),
  ('S511202400', 'S GEAR:M0.8Z50', 2, 50348),
  ('S511202601', 'GUIDE:PRESS:LOWER:SD', 2, 51212),
  ('S511203501', 'TIMING PULLEY:S2M30T:D-CUT', 4, 112359),
  ('S511204802', 'GUIDE:SUPPORT:REAR:SD', 1, 54587),
  ('S511204905', 'COVER:ACTUATOR:SD', 2, 50557),
  ('S511300300', 'ROLLER:IDLE:BELT:SD', 1, 159134),
  ('S511301100', 'LINK:MOVING:GRIP:SD', 2, 54508),
  ('S511301200', 'BUSH:STOPPER:SD', 1, 51485),
  ('S511301300', 'GEAR:DOUBLE:M0.5Z52_S/S2M26T', 2, 51534),
  ('S511301400', 'TIMING PULLEY:S2M20T', 2, 100789),
  ('S511301800', 'LINK:ROTATE:GRIP', 8, 8993),
  ('S511302001', 'LINK:JYABARA:FD STOPPER', 2, 50953),
  ('S511302101', 'LINK:JYABARA:BASE FRAME', 2, 48889),
  ('S511302202', 'GRIP:FD STOPPER:SD', 2, 117472),
  ('S511302302', 'HOLDER:PADDLE:LOWER:SD', 4, 212466),
  ('S511302402', 'LINK:ROTATE:SOLENOID', 2, 49562),
  ('S511303905', 'TAMPER TRAY:FRONT:SD', 1, 45232),
  ('S511304005', 'TAMPER TRAY:REAR:SD', 1, 41350),
  ('S511304108', 'PAPER BASE:TAMPER:SD', 1, 55568),
  ('S511304205', 'RACK GEAR:TAMPER:', 1, 122092),
  ('S511304301', 'S GEAR:DOUBLE:M0.5Z44/M1Z14:TAMPER', 2, 49900),
  ('S511307201', 'TIMING PULLEY:S2M30T:w. ENCODER', 2, 52428),
  ('S511400203', 'COVER:H/N:SD STAPLER', 2, 44033),
  ('S511501500', 'BUSH:SLIDE:MAIN BLADE', 2, 103160),
  ('S511501601', 'H GEAR:M1.25Z46:MAIN BLADE', 1, 54995),
  ('S511501701', 'H GEAR:DOUBLE:M1.25Z24/M1Z46', 1, 49980),
  ('S511501800', 'S GEAR:M2Z17:FOLDING ROLL', 2, 88784),
  ('S511501900', 'S GEAR:M2Z14:FOLDING IDLE', 2, 59190),
  ('S511502000', 'GEAR:DOUBLE:M2Z15_S/M1.25Z40_H', 1, 51226),
  ('S511502102', 'H GEAR:DOUBLE:M1Z34/M0.5Z80', 1, 36488),
  ('S511502203', 'CAM:UPPER GUIDE:FOLDING ROLL:FRONT', 2, 52437),
  ('S511502300', 'S GEAR:M1Z38:UPPER GUIDE ROTATE', 2, 46309),
  ('S511503202', 'CAM:UPPER GUIDE:FOLDING ROLL:REAR', 2, 40491),
  ('S511504101', 'H GEAR:DOUBLE:M1.25Z24/M1Z60', 1, 43923),
  ('S511504203', 'H GEAR:DOUBLE:M1Z28/M0.5Z96', 1, 45283),
  ('S511531600', 'LINK:MAIN BLADE', 2, 51649),
  ('S511600305', 'GUIDE:3-FOLD EXIT:LOWER', 1, 55299),
  ('S511601209', 'GUIDE:JAM CLEAR:3-FOLD', 1, 55204),
  ('S511601300', 'GEAR:RACK:3-FOLD BLADE', 2, 94722),
  ('S511601501', 'S GEAR:M0.8Z46', 2, 59873),
  ('S511601601', 'GEAR:DOUBLE:M0.8Z15_S/M0.5Z93_H', 1, 53219),
  ('S511601700', 'ROLLER:IDLE:MAIN EXIT', 4, 191518),
  ('S511601800', 'ROLLER:IDLE:3-FOLD BLADE', 1, 195773),
  ('S511601903', 'SEPARATE PAWL:3-FOLD', 2, 51897),
  ('S511602101', 'S GEAR:SEPARATE PAWL', 2, 26433),
  ('S511602204', 'KNOB:FOLDING ROLL', 2, 52969),
  ('S511602300', 'S GEAR:M2Z20', 2, 46245),
  ('S511602401', 'S GEAR:M2Z15', 2, 49560),
  ('S511602502', 'S GEAR:M2Z13', 1, 39413),
  ('S511604001', 'BUSH:IDLE ROLL PRESS', 8, 213854),
  ('S511606200', 'S GEAR:M1Z38', 2, 44950),
  ('S511606300', 'S GEAR:M1Z26', 2, 108319),
  ('S511606600', 'S GEAR:M1Z34', 2, 104604),
  ('S511606800', 'BUSH:3-FOLD SEPARATE PAWL', 2, 33487),
  ('S5116A2201', 'KNOB:FOLDING ROLL, LXK', 2, 1145),
  ('S511700206', 'HINGE TRAY:MAIN', 1, 46955),
  ('S511700307', 'BASE TRAY:SD', 1, 41882),
  ('S511700402', 'TRAY:SUPPORT:SD', 1, 36307),
  ('S511700603', 'ARM:PRESSURE:SD', 1, 43535),
  ('S511700801', 'ARM:SUPPORT:SD', 1, 39942),
  ('S511702010', 'SHIELD:SD', 1, 39820),
  ('S5117A0202', 'HINGE TRAY:MAIN, LXK', 1, 996),
  ('S5117A0300', 'BASE TRAY:SD, LXK', 1, 1464),
  ('S5117A0400', 'TRAY:SUPPORT:SD, LXK', 1, 107),
  ('S5117A0601', 'ARM:PRESSURE:SD, LXK', 1, 574),
  ('S5117A0800', 'ARM:SUPPORT:SD, LXK', 1, 734),
  ('S5117A2002', 'SHIELD:SD, LXK', 1, 1833),
  ('ML61A070502A#1', 'M3 4.2" GRAPHIC HOLDE- PLATE WHITE', 2, 237504),
  ('ML61A070502A#2', 'M3 4.2" GRAPHIC Housing plate WHITE', 2, 1211511),
  ('ML61A070502A#3', 'M3 4.2" GRAPHIC Housing plate WHITE', 2, 3179),
  ('ML61A070741A', '7-SEGMENT SMALL CASE COVER #1 WHITE', 8, 221414),
  ('ML61A070788A', 'NEWTON 0.97inch Case cover Black', 4, 15182),
  ('ML61A070788B', 'NEWTON 0.97inch Case cover WHITE', 4, 7132),
  ('ML61A070789A', 'NEWTON 0.97inch Button Black', 8, 8098),
  ('ML61A070789B', 'NEWTON 0.97inch Button Black', 8, 2670),
  ('ML61A070992A', 'ESL PRO S 1.0 INCH CASE COVER Black', 4, 8189),
  ('ML61A070992B', 'ESL PRO S 1.0 INCH CASE COVER WHITE', 4, 4908),
  ('ML61A071025A', 'NEWTON CORE 9.7INCH CASE FRONT GRAY', 1, 21556),
  ('ML61A071025C', 'NEWTON CORE 9.7INCH CASE FRONT WHITE', 1, 6797),
  ('ML61A071025D', 'NEWTON CORE 9.7INCH CASE FRONT Black', 1, 3379),
  ('ML61A071026A', 'NEWTON CORE 9.7INCH HOUSING-REAR GRAY', 1, 23206),
  ('ML61A071026C', 'NEWTON CORE 9.7INCH HOUSING-REAR WHITE', 1, 8868),
  ('ML61A071026D', 'NEWTON CORE 9.7INCH HOUSING-REAR Black', 1, 2426),
  ('ML61A071027A', 'NEWTON CORE 9.7INCH CASE-COVER GRAY GRAY', 4, 5118),
  ('ML61A071027C', 'NEWTON CORE 9.7INCH CASE-COVER WH WHITE', 4, 1404),
  ('ML61A071027D', 'NEWTON CORE 9.7INCH CASE-COVER BK Black', 4, 406),
  ('ML61A071077A#1', 'NEWTON-S_BUTTON NEWTON-S_BUTTON WH WHITE', 8, 933488),
  ('ML61A071077A#2', 'NEWTON-S_BUTTON NEWTON-S_BUTTON WH WHITE', 8, 387725),
  ('ML61A071077B#1', 'NEWTON-S_BUTTON NEWTON-S_BUTTON BK Black', 8, 157043),
  ('ML61A071077B#2', 'NEWTON-S_BUTTON NEWTON-S_BUTTON BK Black', 8, 177298),
  ('ML61A071077D', 'NEWTON-S_BUTTON NEWTON-S_BUTTON BK GRAY', 8, 47854),
  ('ML61A071094A', 'NEWTON PRO_2.2-INCH CASE-COVER WH WHITE', 4, 41500),
  ('ML61A071094B', 'NEWTON PRO_2.2-INCH CASE-COVER BK Black', 4, 448343),
  ('ML61A071098A', 'NEWTON PRO_9.7-INCH CASE-COVER WH WHITE', 4, 4313),
  ('ML61A071098B', 'NEWTON PRO_9.7-INCH CASE-COVER BK Black', 4, 5570),
  ('ML61A071098C', 'NEWTON PRO_9.7-INCH CASE-COVER GRAY GRAY', 4, 1062),
  ('ML61A071122A', 'NEWTON-CORE 2.7 INCH CASE UPPER BLACK', 4, 12),
  ('ML61A071122B', 'NEWTON-CORE 2.7 INCH CASE UPPER WHITE', 4, 13982),
  ('ML61A071122C', 'NEWTON-CORE 2.7 INCH CASE UPPER GRAY', 4, 5),
  ('ML61A071123A', 'NEWTON-CORE 2.7 INCH CASE LOWER BLACK', 4, 1238),
  ('ML61A071123B', 'NEWTON-CORE 2.7 INCH CASE LOWER WHITE', 4, 14806),
  ('ML61A071123C', 'NEWTON-CORE 2.7 INCH CASE LOWER GRAY', 4, 5),
  ('ML61A071205A', 'MECCA向-1.3-INCH Case-Battery WH WHITE', 2, 3035),
  ('ML61A071289A', 'Power Rail COVER BATTERY PRS2', 2, 360),
  ('ML61A071289B', 'Power Rail COVER BATTERY PRS2', 2, 91743),
  ('ML61A071290B', 'Power Rail CASE COVER RC', 2, 97264),
  ('ML61A071291A', 'Power Rail CAP RAIL PRS2', 2, 110),
  ('ML61A071291B', 'Power Rail CAP RAIL PRS2', 2, 93269),
  ('ML61A071310A', '31.5 INCH CASE TOP(POWBANK) BLACK', 1, 146),
  ('ML61A071311A', '31.5 INCH CASE BOTTOM(POWBANK) BLACK', 1, 133),
  ('ML61A071312A', '31.5 INCH COVER BATTERY BLACK', 2, 38),
  ('ML61A071314A', 'Power Rail CASE BUTTON', 4, 189682),
  ('ML61A071322A', 'Power Rail LIGH PIPE', 4, 53110),
  ('ML61A071361A', 'NEWTON CORE PLUSs 4.2" CASE COVER', 1, 3718),  -- 원본 Cavity 8X8
  ('ML61A071361B', 'NEWTON CORE PLUSs 4.2" CASE COVER', 1, 5828),  -- 원본 Cavity 8X8
  ('ML61A071366A', 'NEWTON CORE PLUS 2.1" CASE COVER WHITE', 1, 158186),  -- 원본 Cavity 8X8
  ('ML61A071366B', 'NEWTON CORE PLUS 2.1" CASE COVER BLACK', 1, 237693),  -- 원본 Cavity 8X8
  ('ML61A071366C', 'NEWTON CORE PLUS 2.1" CASE COVER GRAY', 1, 40393),  -- 원본 Cavity 8X8
  ('ML61A071498A', 'NEWTON E-PAPER 32-INCH CASE BUTTON WHITE', 4, 620),
  ('ML61A071499A', 'NEWTON E-PAPER 32-INCH CASE-BRACKET WHITE', 1, 3405),
  ('ML61A071500A', 'NEWTON E-PAPER 32-INCH CASE-BATTERY-TOP WHITE', 1, 3317),
  ('ML61A071501A', 'NEWTON E-PAPER 32-INCH CASE-BATTERY-BOTTOM WHITE', 1, 3418),
  ('ML61A071596A', 'ESL 2.0 CORE PLUS CASE HOLDER-CLIP WHITE', 8, 15363),
  ('ML61A071596C', 'ESL 2.0 CORE PLUS CASE HOLDER-CLIP GRAY', 8, 34588),
  ('ML61A071610B', 'ESL 2.0 CORE PLUS PRS31HT CAP RAIL WHITE', 2, 6309),
  ('ML61A071620B', 'ESL 2.0 CORE PLUS PRS31HT CASE BATTERY BPRS WHITE', 2, 5991),
  ('ML61A180039A', 'NEWTON E-PAPER 32-INCH CASE HOLDER-CLIP WHITE', 2, 10366),
  ('ML61A190243B#1', 'M3 4.2" GRAPHIC Housing rear GRAY', 4, 185843),
  ('ML61A190243B#2', 'M3 4.2" GRAPHIC Housing rear GRAY', 4, 491904),
  ('ML61A190243B#3', 'M3 4.2" GRAPHIC Housing rear GRAY', 4, 53872),
  ('ML61A190258B', 'M3 2.7" HOUSING REAR GRAY', 2, 133991),
  ('ML61A190285B#1', 'M3 2.6" HOUSING REAR GRAY', 2, 2220786),
  ('ML61A190285B#2', 'M3 2.6" Housing rear GRAY', 4, 941654),
  ('ML61A190285E#1', 'M3 2.6" HOUSING REAR GRAY', 2, 0),
  ('ML61A190285E#2', 'M3 2.6" Housing rear GRAY', 4, 25506),
  ('ML61A190385B#1', 'M3_3.52" ALDI HOUSING REAR GRAY', 4, 168499),
  ('ML61A190385B#2', 'M3_3.52" ALDI HOUSING REAR GRAY', 8, 86262),
  ('ML61A190385C#1', 'M3_3.52" ALDI HOUSING REAR GRAY', 4, 324322),
  ('ML61A190385C#2', 'M3_3.52" ALDI HOUSING REAR GRAY', 8, 534425),
  ('ML61A190385C#3', 'M3_3.52" ALDI HOUSING REAR GRAY', 4, 626056),
  ('ML61A190393A', 'M3 4.2" GRAPHIC Housing rear GRAY', 2, 25235),
  ('ML61A190426A', 'NEWTON 0.97inch Front window NA', 4, 1910),
  ('ML61A190426C', 'NEWTON 0.97inch Front window TSP', 4, 1015),
  ('ML61A190427A', 'NEWTON 0.97inch Housing rear Black', 4, 12145),
  ('ML61A190427B', 'NEWTON 0.97inch Housing rear WHITE', 4, 6170),
  ('ML61A190488A', 'TRACE COIN TYPE TAG CASE TRACE COIN TYPE TAG WH WHITE', 8, 1458),
  ('ML61A190489A', 'TRACE COIN TYPE TAG HOUSING-REAR WH WHITE', 8, 1747),
  ('ML61A190558A#1', 'NEWTON PRO_2.6-INCH HOUSING-REAR WHITE', 4, 328604),
  ('ML61A190558A#2', 'NEWTON PRO_2.6-INCH HOUSING-REAR WHITE', 4, 329496),
  ('ML61A190558A#3', 'NEWTON PRO_2.6-INCH HOUSING-REAR WHITE', 4, 240010),
  ('ML61A190558A#4', 'NEWTON PRO_2.6-INCH HOUSING-REAR WHITE', 4, 168386),
  ('ML61A190558A#5', 'NEWTON PRO_2.6-INCH HOUSING-REAR WHITE', 4, 52758),
  ('ML61A190558A#6', 'NEWTON PRO_2.6-INCH HOUSING-REAR WHITE', 4, 147331),
  ('ML61A190558A#7', 'NEWTON PRO_2.6-INCH HOUSING-REAR WHITE', 4, 156278),
  ('ML61A190558B#1', 'NEWTON PRO_2.6-INCH HOUSING-REAR Black', 4, 356290),
  ('ML61A190558B#2', 'NEWTON PRO_2.6-INCH HOUSING-REAR Black', 4, 125574),
  ('ML61A190558B#3', 'NEWTON PRO_2.6-INCH HOUSING-REAR Black', 4, 80478),
  ('ML61A190558B#4', 'NEWTON PRO_2.6-INCH HOUSING-REAR Black', 4, 15998),
  ('ML61A190558B#5', 'NEWTON PRO_2.6-INCH HOUSING-REAR Black', 4, 25938),
  ('ML61A190558B#6', 'NEWTON PRO_2.6-INCH HOUSING-REAR Black', 4, 8104),
  ('ML61A190558B#7', 'NEWTON PRO_2.6-INCH HOUSING-REAR Black', 4, 0),
  ('ML61A190558C#1', 'NEWTON PRO_2.6-INCH HOUSING-REAR GRAY', 4, 41187),
  ('ML61A190558C#2', 'NEWTON PRO_2.6-INCH HOUSING-REAR GRAY', 4, 43008),
  ('ML61A190560A#1', 'INJ NEWTON PRO_1.6-INCH HOUSING-REAR WHITE', 4, 346825),
  ('ML61A190560A#2', 'INJ NEWTON PRO_1.6-INCH HOUSING-REAR WHITE', 4, 236721),
  ('ML61A190560A#3', 'INJ NEWTON PRO_1.6-INCH HOUSING-REAR WHITE', 4, 145933),
  ('ML61A190560A#4', 'INJ NEWTON PRO_1.6-INCH HOUSING-REAR WHITE', 4, 145569),
  ('ML61A190560B#1', 'INJ NEWTON PRO_1.6-INCH HOUSING-REAR Black', 4, 26828),
  ('ML61A190560B#2', 'INJ NEWTON PRO_1.6-INCH HOUSING-REAR Black', 4, 87059),
  ('ML61A190560B#3', 'INJ NEWTON PRO_1.6-INCH HOUSING-REAR Black', 4, 38316),
  ('ML61A190560B#4', 'INJ NEWTON PRO_1.6-INCH HOUSING-REAR Black', 4, 37147),
  ('ML61A190587A', 'NEWTON-PRO_2.7-INCH HOUSING-REAR WHITE', 4, 129405),
  ('ML61A190587B', 'NEWTON-PRO_2.7-INCH HOUSING-REAR Black', 4, 10964),
  ('ML61A190601A', 'NEWTON PRO_7.5-INCH HOUSING-REAR WHITE', 2, 32513),
  ('ML61A190601B', 'NEWTON PRO_7.5-INCH HOUSING-REAR Black', 2, 43791),
  ('ML61A190601C', 'NEWTON PRO_7.5-INCH HOUSING-REAR GRAY', 2, 144330),
  ('ML61A190601E', 'NEWTON PRO_7.5-INCH HOUSING-REAR GRAY', 2, 9368),
  ('ML61A190603A', 'NEWTON PRO_9.7-INCH HOUSING-REAR WHITE', 1, 27173),
  ('ML61A190603B', 'NEWTON PRO_9.7-INCH HOUSING-REAR Black', 1, 33590),
  ('ML61A190603C', 'NEWTON PRO_9.7-INCH HOUSING-REAR GRAY', 1, 11203),
  ('ML61A190689A#1', 'NEWTON PRO_2.6-INCH HOUSING-REAR WHITE', 4, 2164),
  ('ML61A190689A#2', 'NEWTON PRO_2.6-INCH HOUSING-REAR WHITE', 4, 219370),
  ('ML61A190689A#3', 'NEWTON PRO_2.6-INCH HOUSING-REAR WHITE', 4, 85320),
  ('ML61A190689A#4', 'NEWTON PRO_2.6-INCH HOUSING-REAR WHITE', 4, 130984),
  ('ML61A190689A#5', 'NEWTON PRO_2.6-INCH HOUSING-REAR WHITE', 4, 410242),
  ('ML61A190689A#6', 'NEWTON PRO_2.6-INCH HOUSING-REAR WHITE', 4, 49837),
  ('ML61A190708A', 'MECCA向-1.3-INCH HOUSING REAR WHITE', 2, 4210),
  ('ML61A190709A', 'NEWTON-CORE 4.2 INCH HOUSING REAR GRAY GRAY', 4, 158227),
  ('ML61A190718A', 'SPECTRA-6__4.0-INCH HOUSING-REAR WHITE', 2, 4829),
  ('ML61A190718B', 'SPECTRA-6__4.0-INCH HOUSING-REAR Black', 2, 3144),
  ('ML61A190719A', 'SPECTRA-6__7.3-INCH HOUSING-REAR', 1, 2235),
  ('ML61A190719B', 'SPECTRA-6__7.3-INCH HOUSING-REAR', 1, 3666),
  ('ML61A190775A', 'LIDL 5.85INCH HOUSING FRONT GRAY', 2, 272693),
  ('ML61A190798A', 'ESL M3 2.9 LANYARD V2 HOUSING-REAR', 4, 12),
  ('ML61A190798B', 'ESL M3 2.9 LANYARD V2 HOUSING-REAR', 4, 670),
  ('ML61A190799A', 'ESL M3 4.2 LANYARD V2 HOUSING-REAR', 4, 0),
  ('ML61A190799B', 'ESL M3 4.2 LANYARD V2 HOUSING-REAR', 4, 401),
  ('ML61A190802A', 'PRS2 TAG CASE REAR TAG1.6H', 4, 78820),
  ('ML61A190814A', 'NEWTON CORE PLUSs 4.2" FRONT WINDOW', 2, 159232),
  ('ML61A190814B', 'NEWTON CORE PLUSs 4.2" FRONT WINDOW', 2, 15810),
  ('ML61A190814C', 'NEWTON CORE PLUSs 4.2" FRONT WINDOW', 2, 18696),
  ('ML61A190815A', 'NEWTON CORE PLUSs 4.2" CASE REAR', 2, 139682),
  ('ML61A190815B', 'NEWTON CORE PLUSs 4.2" CASE REAR', 2, 18238),
  ('ML61A190815C', 'NEWTON CORE PLUSs 4.2" CASE REAR', 2, 19542),
  ('ML61A190832A#1', 'NEWTON CORE PLUS 2.8" FRONT WINDOW', 1, 86567),  -- 원본 Cavity 2X1X4
  ('ML61A190832A#2', 'NEWTON CORE PLUS 2.8" FRONT WINDOW', 1, 125638),  -- 원본 Cavity 2X1X4
  ('ML61A190832A#3', 'NEWTON CORE PLUS 2.8" FRONT WINDOW', 1, 20053),  -- 원본 Cavity 2X1X4
  ('ML61A190832A#4', 'NEWTON CORE PLUS 2.8" FRONT WINDOW', 1, 58704),  -- 원본 Cavity 2X1X4
  ('ML61A190832A#5', 'NEWTON CORE PLUS 2.8" FRONT WINDOW', 1, 21384),  -- 원본 Cavity 2X1X4
  ('ML61A190832B#1', 'NEWTON CORE PLUS 2.8" FRONT WINDOW', 1, 69355),  -- 원본 Cavity 2X1X4
  ('ML61A190832B#2', 'NEWTON CORE PLUS 2.8" FRONT WINDOW', 1, 96262),  -- 원본 Cavity 2X1X4
  ('ML61A190832B#3', 'NEWTON CORE PLUS 2.8" FRONT WINDOW', 1, 64238),  -- 원본 Cavity 2X1X4
  ('ML61A190832B#4', 'NEWTON CORE PLUS 2.8" FRONT WINDOW', 1, 0),  -- 원본 Cavity 2X1X4
  ('ML61A190833A#1', 'NEWTON CORE PLUS 2.8" CASE REAR', 4, 99195),
  ('ML61A190833A#2', 'NEWTON CORE PLUS 2.8" CASE REAR', 4, 93158),
  ('ML61A190833A#3', 'NEWTON CORE PLUS 2.8" CASE REAR', 4, 76442),
  ('ML61A190833B#1', 'NEWTON CORE PLUS 2.8" CASE REAR', 4, 235466),
  ('ML61A190833B#2', 'NEWTON CORE PLUS 2.8" CASE REAR', 4, 31577),
  ('ML61A190833B#3', 'NEWTON CORE PLUS 2.8" CASE REAR', 4, 0),
  ('ML61A190834A', 'NEWTON CORE PLUS 3.5" FRONT WINDOW', 1, 14748),  -- 원본 Cavity 2X1X4
  ('ML61A190834B', 'NEWTON CORE PLUS 3.5" FRONT WINDOW', 1, 3059),  -- 원본 Cavity 2X1X4
  ('ML61A190834C#1', 'NEWTON CORE PLUS 3.5" FRONT WINDOW', 1, 230730),  -- 원본 Cavity 2X1X4
  ('ML61A190834C#2', 'NEWTON CORE PLUS 3.5" FRONT WINDOW', 1, 20185),  -- 원본 Cavity 2X1X4
  ('ML61A190835A', 'NEWTON CORE PLUS 3.5" CASE REAR', 4, 11667),
  ('ML61A190835B', 'NEWTON CORE PLUS 3.5" CASE REAR', 4, 3395),
  ('ML61A190835C', 'NEWTON CORE PLUS 3.5" CASE REAR', 4, 166044),
  ('ML61A190838A', 'NEWTON A 2.8" CASE REAR', 4, 11147),
  ('ML61A190838B', 'NEWTON A 2.8" CASE REAR', 4, 38),
  ('ML61A190875A', 'M3_3.52 HOUSING REAR GRAY', 4, 6081),
  ('ML61A190907A#1', 'PRS31 1.6INCH CASE REAR WHITE', 4, 217544),
  ('ML61A190907A#2', 'PRS31 1.6INCH CASE REAR WHITE', 4, 133501),
  ('ML61A190911A', 'NEWTON E-PAPER 32-INCH CASE HOUSING-FRONT WHITE', 1, 2319),
  ('ML61A190912A', 'NEWTON E-PAPER 32-INCH CASE HOUSING REAR WHITE', 1, 2814),
  ('ML61A190913A', 'NEWTON E-PAPER 32-INCH CASE HOUSING-HOLDER WHITE', 4, 466),
  ('ML61A190927C', 'ESL 2.0 CORE PLUS CASE HOLDER-CLIP GRAY', 4, 63541),
  ('ML61A190928C', 'ESL 2.0 CORE PLUS CASE HOLDER-CLIP GRAY', 4, 54558),
  ('ML61A190946A', 'ESL 2.0 CORE PLUS ESL 1.6H PRO WHITE', 4, 14028),
  ('ML61A190946B', 'ESL 2.0 CORE PLUS ESL 1.6H PRO BLACK', 4, 3151),
  ('ML63A020068A', 'Power Rail CASE COVER BATTERY BPRS2', 2, 1000),
  ('ML63A020068B', 'Power Rail CASE COVER BATTERY BPRS2', 2, 81465),
  ('ML63A020074B', 'ESL 2.0 CORE PLUS PRS31HT COVER BATTERY BPRS WHITE', 2, 5991),
  ('ML84A010805B', 'M3_3.52" STD HOUSING REAR GRAY', 4, 158596),
  ('ML84A010867A', 'ESL PRO S 1.0 INCH HOUSING REAR Black', 4, 2561),
  ('ML84A010867B', 'ESL PRO S 1.0 INCH HOUSING REAR WHITE', 4, 2473),
  ('ML84A010971A', 'MECCA向-1.3-INCH HOUSING FRONT WHITE', 2, 3170),
  ('ML84A010989B', 'Power Rail CASE BODY RC PRS2', 2, 17800),
  ('ML84A010989D', 'PRS31 1.6INCH PRS31 CASE-BODY_RC_BPRS WHITE', 2, 84966),
  ('ML84A011002A', '31.5 INCH CASE MIDDLE BLACK', 1, 75),
  ('ML84A011114B', 'ESL 2.0 CORE PLUS PRS31HT CASE-BODY_RC_BPRS WHITE', 2, 6862),
  ('MW61-00006U', 'M2-1.6"-STD CASE FRONT WHITE', 4, 603582),
  ('MW61-00006V', 'm2-2.2"-STD CASE FRONT WHITE', 4, 253709),
  ('MW61-00006W', 'm2-2.2"-STD CASE REAR WHITE', 4, 268042),
  ('MW61-00017M#1', '7-Segment Large Housing Lable 1次 WHITE', 4, 1677969),
  ('MW61-00017M#2', '7-Segment Large Housing Lable 2次 WHITE', 4, 951414),
  ('MW61-00017N#1', '7-Segment Large Housing Front WHITE', 4, 1563237),
  ('MW61-00017N#2', '7-Segment Large Housing Front 2次 WHITE', 4, 862696),
  ('MW61-00017R#1', '7 - SEGMENT MIDDLE Housing Lable 1次 WHITE', 4, 1662189),
  ('MW61-00017R#2', '7 - SEGMENT MIDDLE Housing Lable 2次 WHITE', 4, 1597410),
  ('MW61-00017S#1', '7 - SEGMENT MIDDLE Housing Front WHITE', 4, 1564125),
  ('MW61-00017S#2', '7 - SEGMENT MIDDLE Housing Front 1次 REWE WHITE', 4, 1130998),
  ('MW61-00018Y', '7-SEGMENT SMALL HOUSING REAR #2 WHITE', 4, 1109188),
  ('MW61-00018Z', '7-SEGMENT SMALL HOUSING FRONT #2 (NEW) WHITE', 4, 1128239),
  ('MW61-00021A', '7 - SEGMENT MIDDLE Housing Front HOME PLUS WHITE', 4, 619),
  ('MW61-00021D#1', '7 - SEGMENT MIDDLE Housing Rear 1次 WHITE', 4, 1973443),
  ('MW61-00021D#2', '7 - SEGMENT MIDDLE Housing Rear 2次 REWE WHITE', 4, 927300),
  ('MW61-00021E#4', '7 - SEGMENT MIDDLE Housing Cover #4 WHITE', 4, 1907114),
  ('MW61-00021E#5', '7 - SEGMENT MIDDLE Housing Cover #5 WHITE', 4, 2308476),
  ('MW61-00021P#1', '7-SEGMENT SMALL HOUSING COVER #1 (NEW) WHITE', 8, 0),
  ('MW61-00021P#2', '7-SEGMENT SMALL HOUSING COVER #2 (NEW) WHITE', 4, 532054),
  ('MW61-00022A#1', '7-SEGMENT SMALL HOUSING LABEL #1 WHITE', 4, 283077),
  ('MW61-00022A#2', '7-SEGMENT SMALL HOUSING LABEL #2 (NEW) WHITE', 4, 976871),
  ('MW61-00022A#3', '7-SEGMENT SMALL HOUSING LABEL #3 WHITE', 4, 5134),
  ('MW61-00025L', '7 - SEGMENT FREEZING HOUSING FRONT #2 WHITE', 2, 765914),
  ('MW61-00025M', '7 - SEGMENT FREEZING HOUSING LABEL WHITE', 4, 495533),
  ('MW61-00025N', '7 - SEGMENT FREEZING HOUSING REAR #2 WHITE', 2, 773878),
  ('MW61-00025P', 'm1-1.6"_STD CASE FRONT TP', 4, 64058),
  ('MW61-00025Q', 'm1-1.6"_STD CASE REAR WHITE', 4, 56342),
  ('MW61-00025S', 'm1-2.2"_STD CASE FRONT TP', 4, 78954),
  ('MW61-00025T', 'm1-2.2"_STD CASE REAR WHITE', 4, 51894),
  ('MW61-00025U', 'm1-2.9"_metro Assy COVER BATT WHITE', 4, 37983),
  ('MW61-00027B', 'm1-1.6"_STD COVER BATT BLACK', 4, 5524),
  ('MW61-00027C', 'm1-1.6"_STD COVER BATT WHITE', 4, 51951),
  ('MW61-00028A', 'm1-1.6"_STD CASE REAR BLACK', 4, 6173),
  ('MW61-00028D', 'm1-2.9"_metro CASE REAR WHITE', 4, 69489),
  ('MW61A00001B', 'M2-1.6"-STD ASSY CASE REAR WHITE', 4, 573524),
  ('MW61A00001C', 'M2-1.6"-STD COVER BATT WHITE', 4, 1458984),
  ('MW61A00001D', 'm1-2.9"_metro CASE FRONT TP', 4, 30864),
  ('MW61A00001P', 'm2-2.2"-STD ASSY CASE REAR WHITE', 4, 37574),
  ('MW61A00001Q', 'm2-2.2"-STD COVER BATT WHITE', 4, 1131204),
  ('MW61A070087A', 'M2 7.5" METRO CASE LED WHITE', 4, 1564),
  ('MW61A070105A', 'M2-1.6"-STD COVER BATT BLACK', 4, 657759),
  ('MW61A190029A', 'M2 7.5" METRO CASE REAR WHITE', 1, 3067),
  ('MW61A190030A', 'M2 7.5" METRO CASE FRONT WHITE', 1, 2793),
  ('MW61A190041A', 'M2-1.6"-STD CASE FRONT BLACK', 4, 223340),
  ('MW61A190041B', 'M2-1.6"-STD CASE FRONT GRAY', 4, 4113),
  ('MW61A190042A', 'M2-1.6"-STD ASSY CASE REAR BLACK', 4, 249402),
  ('MW61A190050A', 'm2-2.2"-STD CASE FRONT BLACK', 4, 114098),
  ('MW61A190051A', 'm2-2.2"-STD CASE REAR GRAY', 4, 110251),
  ('MW63A00001A', '1.6" METRO COVER BATT WHITE', 4, 1274),
  ('MW64-01002C', '7 - SEGMENT MIDDLE Locker WHITE', 8, 2168706),
  ('MW64-01002G', '7-SEGMENT SMALL Locker WHITE', 4, 1828767),
  ('GH64-09647A', 'INJ CAM DECO SM-A165F', 16, 381306),
  ('GH64-09933A', 'INJ CAM DECO A17 LTE (SM-A175G)', 16, 161453),
  ('GH64-10208AS#5', 'UPPER CAM UW_INJECTION', 8, 73793),
  ('GH64-10208AS#6', 'UPPER CAM UW_INJECTION', 8, 106196),
  ('GH64-10208AS#7', 'UPPER CAM UW_INJECTION', 8, 111720),
  ('GH64-10208AS#8', 'UPPER CAM UW_INJECTION', 8, 0),
  ('GH64-10208AS#9', 'UPPER CAM UW_INJECTION', 8, 70203),
  ('GH64-10208AS#10', 'UPPER CAM UW_INJECTION', 8, 70221),
  ('GH64-10210AS#39', 'CAM LOWER OUTER_INJECTION GRAY', 2, 0),
  ('GH64-10210AS#42', 'CAM LOWER OUTER_INJECTION GRAY', 2, 0),
  ('GH64-10210AS#43', 'CAM LOWER OUTER_INJECTION GRAY', 2, 0),
  ('GH64-10210AS#56', 'CAM LOWER OUTER_INJECTION GRAY', 2, 3266),
  ('GH64-10210AS#57', 'CAM LOWER OUTER_INJECTION GRAY', 2, 0),
  ('GH64-10210AS#59', 'CAM LOWER OUTER_INJECTION GRAY', 2, 2175),
  ('GH64-10210AS#60', 'CAM LOWER OUTER_INJECTION GRAY', 2, 0),
  ('GH64-10210BS#39', 'CAM LOWER OUTER_INJECTION DARK BLUE', 2, 78140),
  ('GH64-10210BS#42', 'CAM LOWER OUTER_INJECTION DARK BLUE', 2, 73770),
  ('GH64-10210BS#43', 'CAM LOWER OUTER_INJECTION DARK BLUE', 2, 116926),
  ('GH64-10210BS#56', 'CAM LOWER OUTER_INJECTION DARK BLUE', 2, 92458),
  ('GH64-10210BS#57', 'CAM LOWER OUTER_INJECTION DARK BLUE', 2, 57978),
  ('GH64-10210BS#59', 'CAM LOWER OUTER_INJECTION DARK BLUE', 2, 85486),
  ('GH64-10210BS#60', 'CAM LOWER OUTER_INJECTION DARK BLUE', 2, 50540),
  ('GH64-10211AS#6', 'CAM LOWER INNER_INJECTION', 4, 113550),
  ('GH64-10211AS#32', 'CAM LOWER INNER_INJECTION', 4, 30378),
  ('GH64-10211AS#38', 'CAM LOWER INNER_INJECTION', 4, 94315),
  ('GH64-10211AS#39', 'CAM LOWER INNER_INJECTION', 4, 92653),
  ('GH98-48171A-INJ', 'INJ CAM DECO-A145F', 8, 96194),
  ('GH98-48236A-INJ', 'INJ CAM BRACKET-A145F', 8, 67884),
  ('GH98-48935A-INJ', 'INJ CAM DECO SM-A156E (B/U)', 16, 278061)
;

DO $$
DECLARE
  bad text;
BEGIN
  IF (SELECT count(*) FROM seed_line) <> 83 OR (SELECT count(*) FROM seed_equipment) <> 85
     OR (SELECT count(*) FROM seed_mold) <> 968 THEN
    RAISE EXCEPTION '원천 값 건수가 다르다: 라인 % · 설비 % · 금형 %',
      (SELECT count(*) FROM seed_line), (SELECT count(*) FROM seed_equipment), (SELECT count(*) FROM seed_mold);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM mdm.plant WHERE plant_code = 'PL11') THEN
    RAISE EXCEPTION '공장 PL11 이 없다 — 기초데이터(mes-initial-data.sql)를 먼저 넣는다';
  END IF;

  SELECT string_agg(need.group_code || '.' || need.code, ', ') INTO bad
  FROM (VALUES ('LINE_TYPE', 'LINE'), ('LINE_TYPE', 'WORK_AREA'),
               ('EQUIPMENT_TYPE', 'INJECTION_MOLDING'), ('EQUIPMENT_TYPE', 'PRESS'),
               ('EQUIPMENT_STATUS', 'IN_SERVICE'), ('TOOL_TYPE', 'MOLD'), ('MOLD_PM_TRIGGER_TYPE', 'NONE'))
       AS need(group_code, code)
  WHERE NOT EXISTS (
    SELECT 1 FROM mdm.code_group g JOIN mdm.code_value v ON v.code_group_id = g.code_group_id
    WHERE g.group_code = need.group_code AND v.code = need.code AND v.is_active);
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '코드값이 없다: % — 표준 시드(node dist/seed.js)를 먼저 돌린다', bad;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM seed_injection_process s JOIN mdm.process p ON p.process_code = s.process_code) THEN
    RAISE EXCEPTION '사출 공정이 없다 — 파일 위 seed_injection_process 에 이 DB 의 사출 공정 코드를 더한다. 이 DB 의 공정: %',
      (SELECT coalesce(string_agg(process_code || '(' || process_name || ')', ', ' ORDER BY process_code), '없음') FROM mdm.process);
  END IF;

  SELECT string_agg(s.line_code, ', ') INTO bad FROM seed_line s
  WHERE s.parent_line_code IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM seed_line p WHERE p.line_code = s.parent_line_code AND p.parent_line_code IS NULL);
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '상위 라인이 목록의 최상위 라인이 아니다: %', bad;
  END IF;

  SELECT string_agg(e.equipment_code, ', ') INTO bad FROM seed_equipment e
  WHERE e.line_code IS NOT NULL AND NOT EXISTS (SELECT 1 FROM seed_line l WHERE l.line_code = e.line_code);
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '설비의 라인이 목록에 없다: %', bad;
  END IF;
END $$;

CREATE TEMP TABLE seed_context ON COMMIT DROP AS
SELECT
  (SELECT plant_id FROM mdm.plant WHERE plant_code = 'PL11') AS plant_id,
  (SELECT p.process_id FROM seed_injection_process s JOIN mdm.process p ON p.process_code = s.process_code
   ORDER BY s.priority LIMIT 1) AS injection_process_id;
CREATE TEMP TABLE seed_log (step text NOT NULL, action text NOT NULL, n bigint NOT NULL) ON COMMIT DROP;

\echo 'OMF MES PL11 line/equipment/mold seed: 라인'
WITH inserted AS (
  INSERT INTO mdm.production_line (plant_id, line_code, line_name, name_vi, line_type_code)
  SELECT ctx.plant_id, s.line_code, s.line_name, s.name_vi, s.line_type_code
  FROM seed_line s CROSS JOIN seed_context ctx
  WHERE s.parent_line_code IS NULL
  ON CONFLICT (plant_id, line_code) DO NOTHING
  RETURNING 1
)
INSERT INTO seed_log (step, action, n) SELECT '1 라인', 'INSERT 작업구역·조립', count(*) FROM inserted;

WITH inserted AS (
  INSERT INTO mdm.production_line (plant_id, parent_line_id, line_code, line_name, name_vi, line_type_code)
  SELECT ctx.plant_id, parent.production_line_id, s.line_code, s.line_name, s.name_vi, s.line_type_code
  FROM seed_line s
  CROSS JOIN seed_context ctx
  JOIN mdm.production_line parent ON parent.plant_id = ctx.plant_id AND parent.line_code = s.parent_line_code
  WHERE s.parent_line_code IS NOT NULL
  ON CONFLICT (plant_id, line_code) DO NOTHING
  RETURNING 1
)
INSERT INTO seed_log (step, action, n) SELECT '1 라인', 'INSERT 사출기 하위 라인', count(*) FROM inserted;

\echo 'OMF MES PL11 line/equipment/mold seed: 설비'
WITH inserted AS (
  INSERT INTO mdm.equipment (plant_id, equipment_code, equipment_name, name_vi, equipment_type_code,
                             process_id, production_line_id, status_code, is_active)
  SELECT ctx.plant_id, s.equipment_code, s.equipment_name, s.name_vi, s.equipment_type_code,
         CASE WHEN s.uses_injection_process THEN ctx.injection_process_id END,
         line.production_line_id, 'IN_SERVICE', s.is_active
  FROM seed_equipment s
  CROSS JOIN seed_context ctx
  LEFT JOIN mdm.production_line line ON line.plant_id = ctx.plant_id AND line.line_code = s.line_code
  ON CONFLICT (plant_id, equipment_code) DO NOTHING
  RETURNING 1
)
INSERT INTO seed_log (step, action, n) SELECT '2 설비', 'INSERT', count(*) FROM inserted;

\echo 'OMF MES PL11 line/equipment/mold seed: 금형'
WITH inserted AS (
  INSERT INTO mdm.mold (plant_id, mold_code, mold_name, cavity_count, current_shot_count,
                        status_code, tool_type_code, pm_trigger_type_code)
  SELECT ctx.plant_id, s.mold_code, s.mold_name, s.cavity_count, s.current_shot_count, 'IN_SERVICE', 'MOLD', 'NONE'
  FROM seed_mold s CROSS JOIN seed_context ctx
  ON CONFLICT (plant_id, mold_code) DO NOTHING
  RETURNING 1
)
INSERT INTO seed_log (step, action, n) SELECT '3 금형', 'INSERT', count(*) FROM inserted;

\echo 'OMF MES PL11 line/equipment/mold seed: 결과'
SELECT step, action, n FROM seed_log ORDER BY step, action;

-- 쓴 사출 공정.
SELECT p.process_code AS injection_process, p.process_name
FROM seed_context ctx JOIN mdm.process p ON p.process_id = ctx.injection_process_id;

-- 파일과 다른 기존 행 — 코드가 같아 건드리지 않았다. 화면에서 고친 값이면 그대로 두고, 아니면 화면에서 맞춘다.
SELECT 'LINE' AS kind, s.line_code AS code, line.line_name AS current_name, s.line_name AS seed_name
FROM seed_line s
CROSS JOIN seed_context ctx
JOIN mdm.production_line line ON line.plant_id = ctx.plant_id AND line.line_code = s.line_code
LEFT JOIN mdm.production_line parent ON parent.production_line_id = line.parent_line_id
WHERE line.line_name <> s.line_name OR line.line_type_code <> s.line_type_code
   OR parent.line_code IS DISTINCT FROM s.parent_line_code
UNION ALL
SELECT 'EQUIPMENT', s.equipment_code, equipment.equipment_name, s.equipment_name
FROM seed_equipment s
CROSS JOIN seed_context ctx
JOIN mdm.equipment equipment ON equipment.plant_id = ctx.plant_id AND equipment.equipment_code = s.equipment_code
LEFT JOIN mdm.production_line line ON line.production_line_id = equipment.production_line_id
WHERE equipment.equipment_name <> s.equipment_name OR equipment.equipment_type_code <> s.equipment_type_code
   OR line.line_code IS DISTINCT FROM s.line_code
UNION ALL
SELECT 'MOLD', s.mold_code, mold.mold_name, s.mold_name
FROM seed_mold s
CROSS JOIN seed_context ctx
JOIN mdm.mold mold ON mold.plant_id = ctx.plant_id AND mold.mold_code = s.mold_code
WHERE mold.mold_name <> s.mold_name
ORDER BY 1, 2;

SELECT (SELECT count(*) FROM mdm.production_line line JOIN seed_line s ON s.line_code = line.line_code
          WHERE line.plant_id = (SELECT plant_id FROM seed_context)) AS seed_lines,
       (SELECT count(*) FROM mdm.equipment equipment JOIN seed_equipment s ON s.equipment_code = equipment.equipment_code
          WHERE equipment.plant_id = (SELECT plant_id FROM seed_context)) AS seed_equipment,
       (SELECT count(*) FROM mdm.mold mold JOIN seed_mold s ON s.mold_code = mold.mold_code
          WHERE mold.plant_id = (SELECT plant_id FROM seed_context)) AS seed_molds;

\if :apply
COMMIT;
\echo 'OMF MES PL11 line/equipment/mold seed committed'
\else
ROLLBACK;
\echo 'OMF MES PL11 line/equipment/mold seed dry-run rolled back'
\endif
