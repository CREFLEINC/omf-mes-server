-- 작업계획의 사출 라인 이름 뒤에 톤수를 보인다(예: 사출 1호기 120T · 사용자 결정 2026-12-29). 모델명도 함께 담는다.
ALTER TABLE mdm.equipment
    ADD COLUMN tonnage integer,
    ADD COLUMN model_name varchar(100),
    ADD CONSTRAINT ck_equipment_tonnage CHECK (tonnage IS NULL OR tonnage > 0);

COMMENT ON COLUMN mdm.equipment.tonnage IS
    '사출기 형체력(톤). 사출기(INJECTION_MOLDING)에만 넣는다. 모르거나 사출기가 아니면 NULL';
COMMENT ON COLUMN mdm.equipment.model_name IS
    '제조사 모델명. 모르면 NULL';
