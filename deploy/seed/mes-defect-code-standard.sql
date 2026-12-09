-- 불량코드 기준정보 — 대분류 8 · 상세 37, 공정 연결, 검사 기준 불량코드 목록(IQC 자재 묶음 · OQC 전부).
--
-- 근거: 클라이언트 요청(2026-12-09 · 사용자 지시). 코드 · 이름은 「(삼진비나)생산일보.xlsx」 불량 열에서,
-- IQC 자재 묶음은 「(삼진비나)IQC검사 실적」 검사표 182장의 외관 항목 글에서 나눴다.
-- ⚠ 가안 — LOS 3개, 무광택(APP-05) · 치수 불량(DIM-02)의 베트남어 이름, OQC 목록은 사용자 확인 전이다.
--
-- 선행: 마이그레이션 20261209090000_inspection_plan_defect_code. 운영 DB 에도 넣는 고객 기준정보다.
-- 다시 실행해도 같은 결과다 — 두 번째 실행은 쓰기 0건이다.
--
-- 하는 일
--   1. 불량코드 45 — 코드가 같으면 이름 · 상위 · 사용 여부를 맞춘다. 처분 유형은 건드리지 않는다.
--   2. 목록 밖 불량코드 — 불량 기록이 붙었으면 사용 중지하고, 아니면 공정 연결 · 기준 목록과 함께 지운다.
--   3. 공정 연결 — 이 목록의 코드마다 아래 공정 묶음만 남긴다. 검사 공정(IQC · OQC)에는 잇지 않는다.
--   4. 검사 기준 목록 — OQC 기준 전부와 검사표에 맞춘 품목의 IQC 기준을 묶음 목록으로 바꾼다.
--      못 맞춘 IQC 기준은 건드리지 않는다(화면이 사용 중인 상세 코드 전체를 대신 보여 준다).
--   목록은 화면이 고를 코드를 좁히는 데만 쓰고 저장은 막지 않는다(사용자 결정 2026-12-09).
--
-- 실행
--   SQL_FILE=seed/mes-defect-code-standard.sql seed/load-mes-initial-data.sh --dry-run
--   SQL_FILE=seed/mes-defect-code-standard.sql seed/load-mes-initial-data.sh

\set ON_ERROR_STOP on
\if :{?apply}
\else
\set apply false
\endif

\echo 'OMF MES defect code seed: 원천 값·사전조건'
BEGIN;

-- ⚠ 공정 묶음 — 환경마다 공정 코드가 다르다. 실행 전에 그 DB 의 공정 코드로 고친다.
-- 없는 코드는 건너뛰고 결과에 MISSING 으로 남긴다. 한 묶음에 있는 공정이 하나도 없으면 멈춘다.
CREATE TEMP TABLE seed_process_group (process_group text NOT NULL, process_code text NOT NULL, PRIMARY KEY (process_group, process_code)) ON COMMIT DROP;
INSERT INTO seed_process_group (process_group, process_code)
VALUES
  ('INJECTION', 'INJECTION'),   -- 사출
  ('ASSEMBLY', 'OA-ASSY'),      -- 조립 · 후가공
  ('ASSEMBLY', 'PT-ASSY');

CREATE TEMP TABLE seed_defect_code (code text PRIMARY KEY, parent_code text, name_ko text NOT NULL, name_vi text) ON COMMIT DROP;
INSERT INTO seed_defect_code (code, parent_code, name_ko, name_vi)
VALUES
  ('APP', NULL, '외관', NULL),
  ('APP-01', 'APP', '스크래치', 'Xước mặt'),
  ('APP-02', 'APP', '플러그핀 긁힘', 'Plugin xước'),
  ('APP-03', 'APP', '흑점·백점', 'Chấm đen/trắng'),
  ('APP-04', 'APP', '얼룩', 'Loang'),
  ('APP-05', 'APP', '무광택', NULL),
  ('APP-06', 'APP', '색상 불량', 'Khác màu'),
  ('APP-07', 'APP', '웰드라인', 'Weld line'),
  ('APP-08', 'APP', '찍힘', 'Sứt thành'),
  ('APP-09', 'APP', '동 노출', 'Hở đồng'),
  ('APP-10', 'APP', '레이저 불량', 'In Laser lỗi'),
  ('MLD', NULL, '성형', NULL),
  ('MLD-01', 'MLD', '미성형', 'Chưa thành hình'),
  ('MLD-02', 'MLD', '가스', 'Gas'),
  ('MLD-03', 'MLD', '수축', 'Co lại'),
  ('MLD-04', 'MLD', '버', 'Bavia'),
  ('MLD-05', 'MLD', '테두리 불량', 'Viền răng cưa'),
  ('DIM', NULL, '형상·치수', NULL),
  ('DIM-01', 'DIM', '변형', 'Biến dạng'),
  ('DIM-02', 'DIM', '치수 불량', 'Lõm mặt'),
  ('DIM-03', 'DIM', '절단 불량', 'Cắt lẹm'),
  ('DIM-04', 'DIM', '깨짐', 'Sứt mẻ'),
  ('CON', NULL, '오염·부식', NULL),
  ('CON-01', 'CON', '이물', 'Dị vật'),
  ('CON-02', 'CON', '물 묻음', 'Dính nước'),
  ('CON-03', 'CON', '기름 묻음', 'Dính dầu'),
  ('CON-04', 'CON', '녹', 'Gỉ sét'),
  ('CON-05', 'CON', '산화', 'Oxy hóa'),
  ('MAT', NULL, '재질·부착', NULL),
  ('MAT-01', 'MAT', '찢어짐', 'Rách'),
  ('MAT-02', 'MAT', '주름', 'Nhăn'),
  ('MAT-03', 'MAT', '접착 불량', 'Không dính'),
  ('MAT-04', 'MAT', '선 끊김', 'Đứt dây'),
  ('MAT-05', 'MAT', '이색 혼입', '2 loại màu trong 1 box'),
  ('ASM', NULL, '조립·접합', NULL),
  ('ASM-01', 'ASM', '터미널 조립 불량', 'Dập Terminal lỗi'),
  ('ASM-02', 'ASM', '열융착 불량', 'NG dập nhiệt'),
  ('ASM-03', 'ASM', '초음파 융착 불량', 'NG hàn siêu âm'),
  ('ASM-04', 'ASM', '벌림 불량', 'NG dập tẽ'),
  ('LOS', NULL, '공정 손실', NULL),
  ('LOS-01', 'LOS', '조건 조정 시 불량', NULL),
  ('LOS-02', 'LOS', '시작 불량', 'Hàng NG trước sản xuất'),
  ('LOS-03', 'LOS', 'QC 검사', 'QC check'),
  ('ETC', NULL, '기타', NULL),
  ('ETC-01', 'ETC', '기타 불량', 'Lỗi khác');

-- 공정 묶음마다 잇는 상세 코드.
CREATE TEMP TABLE seed_process_code (process_group text NOT NULL, code text NOT NULL, PRIMARY KEY (process_group, code)) ON COMMIT DROP;
INSERT INTO seed_process_code (process_group, code)
SELECT source.process_group, unnest(source.codes)
FROM (VALUES
  ('INJECTION', ARRAY['APP-01', 'APP-02', 'APP-03', 'APP-04', 'APP-05', 'APP-06', 'MLD-01', 'MLD-02', 'DIM-02', 'CON-01', 'LOS-01', 'LOS-02', 'LOS-03', 'ETC-01']),
  ('ASSEMBLY', ARRAY['APP-08', 'APP-10', 'APP-02', 'DIM-01', 'ASM-01', 'ASM-02', 'ASM-03', 'ASM-04', 'ETC-01'])
) AS source (process_group, codes);

-- 자재 묶음마다 검사 기준에 싣는 상세 코드. OQC 는 출하 OQC 기준 전부에 싣는다.
CREATE TEMP TABLE seed_bundle_code (bundle text NOT NULL, code text NOT NULL, PRIMARY KEY (bundle, code)) ON COMMIT DROP;
INSERT INTO seed_bundle_code (bundle, code)
SELECT source.bundle, unnest(source.codes)
FROM (VALUES
  ('METAL', ARRAY['MLD-04', 'APP-09', 'APP-01', 'DIM-01', 'MLD-05', 'DIM-03', 'CON-05', 'DIM-04', 'CON-04', 'MLD-01', 'ETC-01']),  -- 금속 단자·핀·나사·스프링·인서트
  ('INSULATION', ARRAY['MLD-04', 'MAT-01', 'MAT-02', 'MAT-03', 'APP-06', 'CON-05', 'MLD-05', 'CON-01', 'CON-02', 'CON-03', 'APP-01', 'DIM-01', 'ETC-01']),  -- 절연지·패드·테이프
  ('MOLDED', ARRAY['APP-07', 'MLD-04', 'MLD-03', 'APP-01', 'APP-03', 'MLD-05', 'DIM-01', 'ETC-01']),  -- 사출 구매 부품
  ('ANTENNA', ARRAY['MLD-04', 'DIM-04', 'CON-03', 'MAT-04', 'DIM-01', 'ETC-01']),  -- 안테나
  ('PACKAGING', ARRAY['CON-02', 'CON-03', 'CON-01', 'MAT-01', 'APP-01', 'ETC-01']),  -- 포장재
  ('RESIN', ARRAY['CON-01', 'MAT-05', 'ETC-01']),  -- 원재료 수지
  ('OQC', ARRAY['APP-01', 'APP-03', 'APP-04', 'APP-06', 'APP-08', 'APP-10', 'MLD-01', 'DIM-01', 'DIM-02', 'CON-01', 'ASM-01', 'ETC-01'])  -- OQC 기준 전부(가안)
) AS source (bundle, codes);

-- IQC 기준의 품목 → 자재 묶음. 검사표에는 품목 코드가 없어 모델 번호 · 부품 종류 · 나라 · 방향(L/R/C)이 모두 맞는
-- 품목만 이었고, 새 코드는 이름의 【옛 코드】로 짝을 찾아 함께 넣었다. 수지 검사표는 레진 원재료 전체에 쓰는 표라
-- 신코드 0401 레진(레진 IQC 기준 seed 와 같은 범위)과 그 옛 코드에 잇는다. 묶음은 검사표 외관 항목 글로 나눴다:
-- 원재료 수지 → 수지 · 카톤 · 「dính dầu, không bụi」 → 포장재 · diềm tape · rách · nhăn · không dính → 절연지 ·
-- weld line → 사출 구매 부품 · đứt dây → 안테나 · 나머지 → 금속. 목록을 코드로 고정한다.
CREATE TEMP TABLE seed_iqc_item (item_code text PRIMARY KEY, bundle text NOT NULL) ON COMMIT DROP;
INSERT INTO seed_iqc_item (item_code, bundle)
SELECT unnest(source.item_codes), source.bundle
FROM (VALUES
  -- ADT/Kiểm tra nguyên liệu nhựa / Nguyên liêu nhưa
  ('RESIN', ARRAY[
    '040101-00016', '040101-00022', '040101-00022S', '040101-00029', '040101-00029S', '040101-00042', '040101-00042S', '040101-00043',
    '040101-00043C', '040101-00044', '040101-00045', '040101-00046', '040101-00046S', '040101-00047', '040101-00047C', '040101-00047S',
    '040101-00048', '040101-00048C', '040101-00049', '040101-00050', '040101-00051', '040101-00052', '040101-00053', '040101-00054',
    '040101-00054C', '040101-00055', '040101-00056', '040101-00057', '040101-00058', '040101-00059', '040101-00059C', '040101-00060',
    '040101-00061', '040101-00061C', '040101-00062', '040101-00063', '040101-00063S', '040101-00064', '040101-00064S', '040101-00065',
    '040101-00066', '040101-00067', '040101-00067C', '040101-00068', '040101-00069', '040101-00070', '040101-00070C', '040101-00071',
    '040101-00072', '040101-00073', '040101-00074', '040101-00075', '040101-00076', '040101-00077', '040101-00077C', '040101-00077S',
    '040101-00078', '040101-00078S', '040101-00079', '040101-00080', '040101-00080S', '040101-00081', '040101-00081C', '040101-00081S',
    '040101-00082', '040101-00083', '040101-00084', '040101-00085', '040101-00086', '040101-00087', '040101-00088', '040101-00089',
    '040101-00090', '040101-00091', '040101-00092', '040101-00092S', '040101-00093', '040101-00094', '040101-00095', '040101-00097',
    '040101-00098', '040101-00099', '040101-00104', '040101-00105', '040101-00106', '040101-00107', '040102-00002', '040102-00002C',
    '040102-00003', '040102-00004', '040102-00004C', '040102-00005', '040102-00006', '040102-00006C', '040102-00007', '040102-00008',
    '040102-00008S', '040102-00009', '040102-00010', '040102-00010C', '040102-00011', '040102-00011C', '040102-00012', '040102-00012C',
    '040102-00013', '040102-00013C', '040102-00014', '040102-00014C', '040102-00015', '040102-00015C', '040102-00016', '040102-00016C',
    '040102-00017', '040102-00018', '040102-00019', '040102-00019C', '040102-00020', '040102-00020C', '040102-00020S', '040102-00021',
    '040102-00021C', '040102-00022', '040102-00023', '040102-00024', '040102-00025', '040102-00026', '040102-00027', '040102-00028',
    '040102-00029', '040102-00030', '040102-00031', '040102-00032', '040102-00033', '040103-00001', '040103-00002', '040103-00003',
    '040104-00002', '040104-00002C', '040104-00003', '040104-00004', '040104-00005', '040106-00008', '040106-00009', '040109-00008',
    '040109-00009', '040111-00001', '040111-00002', '040113-00001', '040113-00001C', '040113-00003', '040113-00003C', '040113-00004',
    '040113-00004C', '040113-00005', '040113-00005C', '040113-00006', '040113-00007', '040113-00007C', '040113-00008', '040113-00008C',
    '040113-00009', '040113-00009C', '040113-00010', '040113-00011', '040113-00012', '040113-00013', '040113-00014', '040114-00001',
    '040114-00002', '040114-00003', '040114-00003S', '040114-00004', '040114-00005', '040114-00006', '040114-00006S', '040114-00007',
    '040114-00007C', '040114-00008', '040114-00008C', '040114-00019', '040114-00019C', '040114-00020', '040114-00021', '040114-00022',
    '040114-00023', '040114-00024', '040116-00001', '040117-00001', '040117-00002', '040119-00001', '30100-001BB0', '30100-001BBR',
    '30100-001WH0', '30100-001WHR', '30100-002BK0', '30100-002BKR', '30100-002WH0', '30100-003BK0', '30100-004BK0', '30100-005BK0',
    '30100-005BKR', '30100-006WH0', '30100-006WHR1', '30100-007BK0', '30100-009WH0', '30100-010WH0', '30100-011BK0', '30100-011LG0',
    '30100-012DG0', '30100-013WH0', '30100-015WH0', '30100-016WH0', '30100-017BK0', '30100-021WH0', '30100-026BK0', '30100-027GY0',
    '30100-027GY1', '30100-028WH0', '30100-030BK0', '30100-030WH0', '30100-030WHR', '30100-031GR0', '30100-032GR0', '30100-032TP0',
    '30100-033000', '30100-033BK0', '30100-033GR0', '30100-033WH0', '30100-034BK0', '30100-034GR0', '30100-035BK0', '30114-001BK0',
    '30115-002000', '30115-003BK0', '30115-003BKR', '30115-004BK0', '30115-009GR0', '30115-009GRR', '30200-001WH0', '30200-002TP0',
    '30200-003BK0', '30200-004GN0', '30200-005GY0', '30200-006BK0', '30200-006GY0', '30200-006WH0', '30200-007BK0', '30200-007GY0',
    '30200-007WH0', '30200-007WHR', '30200-008000', '30200-009GR0', '30215-001BK0', '30215-002BK0', '30215-002GRE0', '30215-003BK0',
    '30215-003GRE0', '30215-004BK0', '30215-004BKR1', '30215-005BK0', '30215-005GR0', '30215-006BK0', '30215-006BKR', '30215-006GR0',
    '30215-007GR0', '30215-007GRR', '30300-001BK0', '30300-001TP0', '30400-001000', '30400-003BK0', '30500-001000', '30515-001000',
    '30515-002000', '30515-002BK0', '30515-003000', '30515-003BK0', '30515-004000', '30515-005000', '30515-005BK0', '30515-005GRE0',
    '30515-006BK0', '30515001000', '30515001BK0', '30702-001WH0', '30702-002BK0', '30815-001BK0', '30815-002BK0', '30815-003BK0',
    '30815-003BKR1', '30815-004BK0', '30815-005BK0', '30815-006BK0', '30815-006BKR', '30815-007GR0', '30815-008GR0', '30815-009GR0',
    '30900-001000', '30900-001BK0', '30915-004BK0', '31015-001BK0', '31015-002BK0', '31100-001000', '31100-00100R', '34013-002BK0']),
  -- ADT/A2510 EU / PIN T2510 EU
  ('METAL', ARRAY['40112-009WH0', 'AD0509-00058']),
  -- ADT/A4510 ARG / TERL L A4510 ARG
  ('METAL', ARRAY['40200-051000', 'AD0303-00029']),
  -- ADT/A4510 ARG / TERL R A4510 ARG
  ('METAL', ARRAY['40200-052000', 'AD0303-00031']),
  -- ADT/A4510 AUS / PLUG PIN A4510 AUS
  ('METAL', ARRAY['40108-001BK0', '40108-002WH0', 'AD0509-00027']),
  -- ADT/A4510 AUS / TER 4510 AUS L)
  ('METAL', ARRAY['40200-051001', 'AD0303-00030']),
  -- ADT/A4510 AUS / TER 4510 AUS R
  ('METAL', ARRAY['40200-052001', 'AD0303-00032']),
  -- ADT/A4510 EU / PIN A4510-EU
  ('METAL', ARRAY['40108-003BK0', '40108-007WH0', '40108-008BK0', '40108-008BK1', 'AD0509-00038', 'AD0509-00039']),
  -- ADT/A4510 EU / TERL R A4510-EU)
  ('METAL', ARRAY['40200-050001', 'AD0303-00028']),
  -- ADT/A4510 ID / TER L TA4510 ID
  ('METAL', ARRAY['40200-055000', 'AD0303-00035']),
  -- ADT/A4510 ID / TER R TA4510 ID )
  ('METAL', ARRAY['40200-056000', 'AD0303-00036']),
  -- ADT/A4510 KR / PIN A4510-KR
  ('METAL', ARRAY['40108-004BK0', '40108-004WH0', 'AD0509-00032']),
  -- ADT/A4510 KR / TER L A4510-KR-BR
  ('METAL', ARRAY['40200-049000', 'AD0303-00025']),
  -- ADT/A4510 KR / TER R A4510-KR-BR
  ('METAL', ARRAY['40200-050000', 'AD0303-00027']),
  -- ADT/A4510 TH / A4510 TH
  ('METAL', ARRAY['40110-001BK0', 'AD0509-00056']),
  -- ADT/A4510 UK / TER L A4510-UK
  ('METAL', ARRAY['40200-053000', 'AD0303-00033']),
  -- ADT/A4510 UK / TERL R A4510-UK
  ('METAL', ARRAY['40200-054000', 'AD0303-00034']),
  -- ADT/A4510-A4511 BRZ / PIN TA4510-BRZ
  ('METAL', ARRAY['40108-005BK0', '40108-005WH0', 'AD0509-00034']),
  -- ADT/A4511 UK / TER L A4511-UK
  ('METAL', ARRAY['40200-060000', 'AD0303-00060']),
  -- ADT/A4511 UK / TERL R A4511-UK
  ('METAL', ARRAY['40200-061000', 'AD0303-00061']),
  -- ADT/A4511 US / TERMINAL-L
  ('METAL', ARRAY['40200-069000', 'AD0303-00042']),
  -- ADT/A4511 US / TERMINAL-R
  ('METAL', ARRAY['40200-070000', 'AD0303-00043']),
  -- ADT/A865 ARG / PIN TA865-ARG
  ('METAL', ARRAY['40109-003000', 'AD0509-00043']),
  -- ADT/A865 ARG / TERL L TA865-ARG
  ('METAL', ARRAY['40209-005000', 'AD0303-00048']),
  -- ADT/A865 ARG / TERL R TA865 ARG
  ('METAL', ARRAY['40209-006000', 'AD0303-00049']),
  -- ADT/A865 AUS / PLUG PIN AUS
  ('METAL', ARRAY['40109-008WH0', 'AD0509-00051']),
  -- ADT/A865 AUS / TERMINAL L-A865 AUS
  ('METAL', ARRAY['40209-016000', 'AD0303-00058']),
  -- ADT/A865 AUS / TERMINAL R-A865 AUS
  ('METAL', ARRAY['40209-017000', 'AD0303-00059']),
  -- ADT/A865 BRZ / PIN TA865-BRZ
  ('METAL', ARRAY['40109-003WH0', 'AD0509-00044']),
  -- ADT/A865 EU- EU B / PIN TA865-EU
  ('METAL', ARRAY['40108-003WH0', '40109-001WH0', 'AD0509-00041']),
  -- ADT/A865 EU- EU B / TERL L TA865-EU
  ('METAL', ARRAY['40209-001000', 'AD0303-00044']),
  -- ADT/A865 EU- EU B / TERL R TA865-EU)
  ('METAL', ARRAY['40209-002000', 'AD0303-00045']),
  -- ADT/A865 KR / PIN TA865-KR
  ('METAL', ARRAY['40108-001WH0', '40108-002BK0', '40109-002WH0', 'AD0509-00028', 'AD0509-00042']),
  -- ADT/A865 KR-3PIN / PIN TA865-KR-3PIN
  ('METAL', ARRAY['40109-005000', 'AD0509-00047']),
  -- ADT/A865 KR-3PIN / TERMINAL C
  ('METAL', ARRAY['40209-012000', 'AD0303-00054']),
  -- ADT/A865 KR-3PIN / TERMINAL L
  ('METAL', ARRAY['40209-010000', 'AD0303-00052']),
  -- ADT/A865 KR-3PIN / TERMINAL PIN
  ('METAL', ARRAY['40109-006000', 'AD0509-00048']),
  -- ADT/A865 KR-3PIN / TERMINAL R
  ('METAL', ARRAY['40209-011000', 'AD0303-00053']),
  -- ADT/A865 KR-BR TER / TERL L TA865-KR
  ('METAL', ARRAY['40209-003000', 'AD0303-00046']),
  -- ADT/A865 KR-BR TER / TERL R TA865 KR)
  ('METAL', ARRAY['40209-004000', 'AD0303-00047']),
  -- ADT/A865 TH / A865 TH
  ('METAL', ARRAY['40109-001000', '40109-004WH0', 'AD0509-00040', 'AD0509-00046']),
  -- ADT/A865 UK / PIN TA865-UK
  ('METAL', ARRAY['40109-004000', 'AD0509-00045']),
  -- ADT/A865 UK / SPRING UK
  ('METAL', ARRAY['40209-009000', 'EL0528-00002']),
  -- ADT/A865 UK / TERL L TA865-UK
  ('METAL', ARRAY['40209-007000', 'AD0303-00050']),
  -- ADT/A865 UK / TERL R TA865-UK
  ('METAL', ARRAY['40209-008000', 'AD0303-00051']),
  -- ADT/A865 US / PLUG PIN 865 US
  ('METAL', ARRAY['40109-007000', 'AD0509-00049']),
  -- ADT/A865 US / TERMINAL-L
  ('METAL', ARRAY['40209-014000', 'AD0303-00056']),
  -- ADT/A865 US / TERMINAL-R
  ('METAL', ARRAY['40209-015000', 'AD0303-00057']),
  -- ADT/Kiểm trA TER A200 EU KR BRZ NEW / Terminal EU KR BRZ
  ('METAL', ARRAY['40200-047000', '40200-048000', 'AD0303-00023', 'AD0303-00024']),
  -- ADT/Kiểm trA TER A800 EU KR BRZ NEW / Terminal EU KR BRZ
  ('METAL', ARRAY['40200-006000', '40200-008000', '40200-045000', '40200-046000', 'AD0303-00008', 'AD0303-00010', 'AD0303-00021', 'AD0303-00022']),
  -- ADT/Kiểm tra A800 EU / PIN TA800 EU NEW
  ('METAL', ARRAY['40100-018BK0', '40100-019WH0', 'AD0509-00016', 'AD0509-00017']),
  -- ADT/Kiểm tra A800 UK+ EU / SPRING UK
  ('METAL', ARRAY['40300-002000', 'EL0528-00004']),
  -- ADT/Kiểm tra A800 UK+ EU / Terminal UK-L
  ('METAL', ARRAY['40200-012000', 'AD0303-00014']),
  -- ADT/Kiểm tra A800 UK+ EU / Terminal UK-R
  ('METAL', ARRAY['40200-014000', 'AD0303-00016']),
  -- ADT/Kiểm tra KR / 25w KR
  ('METAL', ARRAY['40112-001WH0', 'AD0509-00057']),
  -- ADT/Kiểm tra UK / A11UK -PIN
  ('METAL', ARRAY['40100-008000', 'AD0509-00006']),
  -- ADT/Kiểm tra UK / PIN UK A4510
  ('METAL', ARRAY['40108-006BK0', '40108-006WH0', 'AD0509-00036']),
  -- ADT/Kiểm tra UK / Terminal A20 ta 300 -UK
  ('METAL', ARRAY['40200-024000', '40200-025000', 'EL0303-00009', 'EL0303-00010']),
  -- ADT/LG65W KR-3PIN / TERMINAL L
  ('METAL', ARRAY['40200-066000', 'AD0303-00039']),
  -- ADT/LG65W KR-3PIN / TERMINAL R
  ('METAL', ARRAY['40200-067000', 'AD0303-00040'])
) AS source (bundle, item_codes);

CREATE TEMP TABLE seed_context ON COMMIT DROP AS
SELECT (SELECT app_user_id FROM app.app_user WHERE login_id = 'admin') AS admin_user_id;

CREATE TEMP TABLE seed_log (step text NOT NULL, action text NOT NULL, n bigint NOT NULL, detail text) ON COMMIT DROP;
CREATE TEMP TABLE seed_changed_plan (inspection_plan_id bigint PRIMARY KEY) ON COMMIT DROP;

DO $$
DECLARE
  bad text;
BEGIN
  SELECT string_agg(DISTINCT x.code, ', ') INTO bad
  FROM (SELECT code FROM seed_process_code UNION SELECT code FROM seed_bundle_code) x
  WHERE NOT EXISTS (SELECT 1 FROM seed_defect_code s WHERE s.code = x.code AND s.parent_code IS NOT NULL);
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '목록에 없는 상세 코드를 가리킨다: %', bad;
  END IF;

  -- 2계층 — 상세로 넣을 코드 밑에 이 목록 밖의 코드가 붙어 있으면 3계층이 된다.
  SELECT string_agg(d.defect_code || ' ← ' || c.defect_code, ', ') INTO bad
  FROM quality.defect_code d
  JOIN seed_defect_code s ON s.code = d.defect_code AND s.parent_code IS NOT NULL
  JOIN quality.defect_code c ON c.parent_defect_code_id = d.defect_code_id
  WHERE NOT EXISTS (SELECT 1 FROM seed_defect_code s2 WHERE s2.code = c.defect_code);
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '상세로 넣을 코드 밑에 하위 코드가 있다(3계층이 된다): %', bad;
  END IF;

  SELECT string_agg(DISTINCT g.process_group, ', ') INTO bad
  FROM seed_process_group g
  WHERE NOT EXISTS (
    SELECT 1 FROM seed_process_group g2 JOIN mdm.process p ON p.process_code = g2.process_code
    WHERE g2.process_group = g.process_group);
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '공정 묶음 % 에 이 DB 의 공정이 하나도 없다 — 파일 위 seed_process_group 을 고친다. 사용 중인 공정: %', bad,
      (SELECT string_agg(process_code || '(' || process_name || ')', ', ' ORDER BY process_code) FROM mdm.process WHERE is_active);
  END IF;

  SELECT string_agg(p.process_code, ', ') INTO bad
  FROM seed_process_group g JOIN mdm.process p ON p.process_code = g.process_code
  WHERE p.process_type_code = 'INSPECTION';
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '검사 공정에는 불량코드를 잇지 않는다: %', bad;
  END IF;
END $$;

\echo 'OMF MES defect code seed: 불량코드'
WITH upserted AS (
  INSERT INTO quality.defect_code AS d (defect_code, defect_name, name_ko, name_vi, parent_defect_code_id, is_active, created_by, updated_by)
  SELECT s.code, s.name_ko, s.name_ko, s.name_vi, NULL, true, context.admin_user_id, context.admin_user_id
  FROM seed_defect_code s
  CROSS JOIN seed_context context
  WHERE s.parent_code IS NULL
  ON CONFLICT (defect_code) DO UPDATE
     SET defect_name = EXCLUDED.defect_name, name_ko = EXCLUDED.name_ko, name_vi = EXCLUDED.name_vi,
         parent_defect_code_id = NULL, is_active = true, updated_by = EXCLUDED.updated_by, version_no = d.version_no + 1
   WHERE (d.defect_name, d.name_ko, d.name_vi, d.parent_defect_code_id, d.is_active)
         IS DISTINCT FROM (EXCLUDED.defect_name, EXCLUDED.name_ko, EXCLUDED.name_vi, NULL::bigint, true)
  RETURNING (xmax = 0) AS inserted
)
INSERT INTO seed_log (step, action, n)
SELECT '1 불량코드 · 대분류', 'INSERT', count(*) FILTER (WHERE inserted) FROM upserted
UNION ALL
SELECT '1 불량코드 · 대분류', 'UPDATE', count(*) FILTER (WHERE NOT inserted) FROM upserted;

WITH upserted AS (
  INSERT INTO quality.defect_code AS d (defect_code, defect_name, name_ko, name_vi, parent_defect_code_id, is_active, created_by, updated_by)
  SELECT s.code, s.name_ko, s.name_ko, s.name_vi, parent.defect_code_id, true, context.admin_user_id, context.admin_user_id
  FROM seed_defect_code s
  JOIN quality.defect_code parent ON parent.defect_code = s.parent_code
  CROSS JOIN seed_context context
  WHERE s.parent_code IS NOT NULL
  ON CONFLICT (defect_code) DO UPDATE
     SET defect_name = EXCLUDED.defect_name, name_ko = EXCLUDED.name_ko, name_vi = EXCLUDED.name_vi,
         parent_defect_code_id = EXCLUDED.parent_defect_code_id, is_active = true,
         updated_by = EXCLUDED.updated_by, version_no = d.version_no + 1
   WHERE (d.defect_name, d.name_ko, d.name_vi, d.parent_defect_code_id, d.is_active)
         IS DISTINCT FROM (EXCLUDED.defect_name, EXCLUDED.name_ko, EXCLUDED.name_vi, EXCLUDED.parent_defect_code_id, true)
  RETURNING (xmax = 0) AS inserted
)
INSERT INTO seed_log (step, action, n)
SELECT '1 불량코드 · 상세', 'INSERT', count(*) FILTER (WHERE inserted) FROM upserted
UNION ALL
SELECT '1 불량코드 · 상세', 'UPDATE', count(*) FILTER (WHERE NOT inserted) FROM upserted;

-- 목록 밖 코드. 불량 기록(생산 실적 불량 유형 포함)이 붙은 것은 남기고 사용 중지한다.
-- 대분류는 기록도 없고 남는 하위도 없을 때만 지운다.
CREATE TEMP TABLE seed_old ON COMMIT DROP AS
SELECT d.defect_code_id, d.defect_code, d.parent_defect_code_id IS NULL AS is_major,
       EXISTS (SELECT 1 FROM quality.defect_record r WHERE r.defect_code_id = d.defect_code_id) AS has_record
FROM quality.defect_code d
WHERE NOT EXISTS (SELECT 1 FROM seed_defect_code s WHERE s.code = d.defect_code);

CREATE TEMP TABLE seed_old_drop ON COMMIT DROP AS
SELECT o.defect_code_id, o.defect_code, o.is_major
FROM seed_old o
WHERE NOT o.has_record
  AND (NOT o.is_major OR NOT EXISTS (
        SELECT 1 FROM quality.defect_code child
        WHERE child.parent_defect_code_id = o.defect_code_id
          AND NOT EXISTS (SELECT 1 FROM seed_old o2 WHERE o2.defect_code_id = child.defect_code_id AND NOT o2.has_record)));

WITH gone AS (
  DELETE FROM quality.inspection_plan_defect_code x
  USING seed_old_drop o
  WHERE x.defect_code_id = o.defect_code_id
  RETURNING x.inspection_plan_id
), changed AS (
  INSERT INTO seed_changed_plan (inspection_plan_id)
  SELECT DISTINCT inspection_plan_id FROM gone
  ON CONFLICT DO NOTHING
)
INSERT INTO seed_log (step, action, n) SELECT '2 목록 밖 코드', 'DELETE 기준 목록 줄', count(*) FROM gone;

WITH gone AS (
  DELETE FROM quality.defect_code_process x USING seed_old_drop o WHERE x.defect_code_id = o.defect_code_id RETURNING 1
)
INSERT INTO seed_log (step, action, n) SELECT '2 목록 밖 코드', 'DELETE 공정 연결', count(*) FROM gone;

WITH gone AS (
  DELETE FROM quality.defect_code d USING seed_old_drop o
  WHERE d.defect_code_id = o.defect_code_id AND NOT o.is_major
  RETURNING d.defect_code
)
INSERT INTO seed_log (step, action, n, detail) SELECT '2 목록 밖 코드', 'DELETE 상세', count(*), string_agg(defect_code, ', ' ORDER BY defect_code) FROM gone;

WITH gone AS (
  DELETE FROM quality.defect_code d USING seed_old_drop o
  WHERE d.defect_code_id = o.defect_code_id AND o.is_major
  RETURNING d.defect_code
)
INSERT INTO seed_log (step, action, n, detail) SELECT '2 목록 밖 코드', 'DELETE 대분류', count(*), string_agg(defect_code, ', ' ORDER BY defect_code) FROM gone;

WITH stopped AS (
  UPDATE quality.defect_code d
     SET is_active = false, updated_by = context.admin_user_id, version_no = d.version_no + 1
    FROM seed_old o, seed_context context
   WHERE d.defect_code_id = o.defect_code_id
     AND d.is_active
     AND NOT EXISTS (SELECT 1 FROM seed_old_drop x WHERE x.defect_code_id = o.defect_code_id)
  RETURNING d.defect_code
)
INSERT INTO seed_log (step, action, n, detail) SELECT '2 목록 밖 코드', 'DEACTIVATE', count(*), string_agg(defect_code, ', ' ORDER BY defect_code) FROM stopped;

\echo 'OMF MES defect code seed: 공정 연결'
CREATE TEMP TABLE seed_link ON COMMIT DROP AS
SELECT DISTINCT d.defect_code_id, p.process_id
FROM seed_process_code pc
JOIN seed_process_group g ON g.process_group = pc.process_group
JOIN mdm.process p ON p.process_code = g.process_code
JOIN quality.defect_code d ON d.defect_code = pc.code;

WITH gone AS (
  DELETE FROM quality.defect_code_process x
  USING quality.defect_code d, seed_defect_code s
  WHERE x.defect_code_id = d.defect_code_id
    AND d.defect_code = s.code
    AND NOT EXISTS (SELECT 1 FROM seed_link l WHERE l.defect_code_id = x.defect_code_id AND l.process_id = x.process_id)
  RETURNING 1
)
INSERT INTO seed_log (step, action, n) SELECT '3 공정 연결', 'DELETE', count(*) FROM gone;

WITH added AS (
  INSERT INTO quality.defect_code_process (defect_code_id, process_id, created_by)
  SELECT l.defect_code_id, l.process_id, context.admin_user_id
  FROM seed_link l
  CROSS JOIN seed_context context
  ON CONFLICT (defect_code_id, process_id) DO NOTHING
  RETURNING 1
)
INSERT INTO seed_log (step, action, n) SELECT '3 공정 연결', 'INSERT', count(*) FROM added;

\echo 'OMF MES defect code seed: 검사 기준 목록'
CREATE TEMP TABLE seed_plan_target ON COMMIT DROP AS
SELECT plan.inspection_plan_id, plan.inspection_type_code, 'OQC'::text AS bundle
FROM quality.inspection_plan plan
WHERE plan.inspection_type_code = 'OQC'
UNION ALL
SELECT plan.inspection_plan_id, plan.inspection_type_code, iqc.bundle
FROM quality.inspection_plan plan
JOIN mdm.item item ON item.item_id = plan.item_id
JOIN seed_iqc_item iqc ON iqc.item_code = item.item_code
WHERE plan.inspection_type_code = 'IQC';

CREATE TEMP TABLE seed_plan_list ON COMMIT DROP AS
SELECT target.inspection_plan_id, code.defect_code_id
FROM seed_plan_target target
JOIN seed_bundle_code bundle ON bundle.bundle = target.bundle
JOIN quality.defect_code code ON code.defect_code = bundle.code;

WITH gone AS (
  DELETE FROM quality.inspection_plan_defect_code x
  USING seed_plan_target target
  WHERE x.inspection_plan_id = target.inspection_plan_id
    AND NOT EXISTS (
      SELECT 1 FROM seed_plan_list l
      WHERE l.inspection_plan_id = x.inspection_plan_id AND l.defect_code_id = x.defect_code_id)
  RETURNING x.inspection_plan_id
), changed AS (
  INSERT INTO seed_changed_plan (inspection_plan_id)
  SELECT DISTINCT inspection_plan_id FROM gone
  ON CONFLICT DO NOTHING
)
INSERT INTO seed_log (step, action, n) SELECT '4 검사 기준 목록', 'DELETE', count(*) FROM gone;

WITH added AS (
  INSERT INTO quality.inspection_plan_defect_code (inspection_plan_id, defect_code_id, created_by)
  SELECT l.inspection_plan_id, l.defect_code_id, context.admin_user_id
  FROM seed_plan_list l
  CROSS JOIN seed_context context
  ON CONFLICT (inspection_plan_id, defect_code_id) DO NOTHING
  RETURNING inspection_plan_id
), changed AS (
  INSERT INTO seed_changed_plan (inspection_plan_id)
  SELECT DISTINCT inspection_plan_id FROM added
  ON CONFLICT DO NOTHING
)
INSERT INTO seed_log (step, action, n) SELECT '4 검사 기준 목록', 'INSERT', count(*) FROM added;

-- 목록은 기준 상세의 일부라 기준 헤더 버전을 올린다 — 화면이 가진 ETag 로 옛 목록을 덮어쓰지 않게.
WITH bumped AS (
  UPDATE quality.inspection_plan plan
     SET version_no = plan.version_no + 1, updated_by = context.admin_user_id
    FROM seed_changed_plan changed, seed_context context
   WHERE plan.inspection_plan_id = changed.inspection_plan_id
  RETURNING 1
)
INSERT INTO seed_log (step, action, n) SELECT '4 검사 기준 목록', 'UPDATE 기준 버전', count(*) FROM bumped;

\echo 'OMF MES defect code seed: 결과'
SELECT step, action, n, detail FROM seed_log ORDER BY step, action;

-- 공정 묶음 — MISSING 은 이 DB 에 없는 공정 코드다.
SELECT g.process_group, g.process_code, coalesce(p.process_name, 'MISSING') AS process_name,
       (SELECT count(*) FROM quality.defect_code_process x WHERE x.process_id = p.process_id) AS linked_codes
FROM seed_process_group g
LEFT JOIN mdm.process p ON p.process_code = g.process_code
ORDER BY g.process_group, g.process_code;

-- 목록을 바꾼 검사 기준 — 종류 · 묶음마다.
SELECT target.inspection_type_code, target.bundle, count(*) AS plans
FROM seed_plan_target target
GROUP BY target.inspection_type_code, target.bundle
ORDER BY target.inspection_type_code, target.bundle;

-- 검사표에 못 맞춘 IQC 기준 — 목록을 건드리지 않았다.
SELECT plan.inspection_plan_code, item.item_code, item.item_name,
       (SELECT count(*) FROM quality.inspection_plan_defect_code x WHERE x.inspection_plan_id = plan.inspection_plan_id) AS list_codes
FROM quality.inspection_plan plan
LEFT JOIN mdm.item item ON item.item_id = plan.item_id
WHERE plan.inspection_type_code = 'IQC'
  AND NOT EXISTS (SELECT 1 FROM seed_plan_target target WHERE target.inspection_plan_id = plan.inspection_plan_id)
ORDER BY plan.inspection_plan_code;

SELECT (SELECT count(*) FROM quality.defect_code WHERE is_active AND parent_defect_code_id IS NULL) AS active_majors,
       (SELECT count(*) FROM quality.defect_code WHERE is_active AND parent_defect_code_id IS NOT NULL) AS active_details,
       (SELECT count(*) FROM quality.defect_code WHERE NOT is_active) AS inactive_codes,
       (SELECT count(*) FROM quality.defect_code_process) AS process_links,
       (SELECT count(*) FROM quality.inspection_plan_defect_code) AS plan_list_rows;

\if :apply
COMMIT;
\echo 'OMF MES defect code seed committed'
\else
ROLLBACK;
\echo 'OMF MES defect code seed dry-run rolled back'
\endif
