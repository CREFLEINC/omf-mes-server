-- 공정 · 설비 · 생산라인의 베트남어 이름 — 베트남어 POP 이 「사출」 「1호기」를 베트남어로 보인다(사용자 결정 2026-12-10).
-- 빈 값을 허용하는 칸을 더하기만 해 옛 코드와 함께 산다. 기존 행은 NULL 이고 화면은 한국어 이름으로 대신 보인다.
ALTER TABLE mdm.process ADD COLUMN name_vi varchar(200);
ALTER TABLE mdm.equipment ADD COLUMN name_vi varchar(200);
ALTER TABLE mdm.production_line ADD COLUMN name_vi varchar(200);

COMMENT ON COLUMN mdm.process.name_vi IS '공정 베트남어 이름. 없으면 process_name 을 보인다';
COMMENT ON COLUMN mdm.equipment.name_vi IS '설비 베트남어 이름. 없으면 equipment_name 을 보인다';
COMMENT ON COLUMN mdm.production_line.name_vi IS '생산라인 · 작업구역 베트남어 이름. 없으면 line_name 을 보인다';
