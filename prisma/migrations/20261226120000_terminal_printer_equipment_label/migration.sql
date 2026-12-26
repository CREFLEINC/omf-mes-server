-- POP 이 설비 QR 라벨(EQUIPMENT_LABEL)을 발행한다(사용자 결정 2026-12-26 · omf-mes-client#2919).
-- 단말 프린터의 지원 출력물 목록이 그 값을 받게 확인 조건을 넓힌다 — 옛 코드는 이 값을 쓰지 않아 배포 중에도 안전하다.
ALTER TABLE app.terminal_printer DROP CONSTRAINT ck_terminal_printer_document_types;
ALTER TABLE app.terminal_printer ADD CONSTRAINT ck_terminal_printer_document_types CHECK (
  supported_document_type_codes <@ ARRAY[
    'MATERIAL_LOT_LABEL', 'GOODS_ISSUE_QR', 'PRODUCTION_LOT_LABEL', 'IDENTIFICATION_TAG',
    'CERTIFICATE_OF_ANALYSIS', 'TOOL_LABEL', 'LOCATION_LABEL', 'EQUIPMENT_LABEL'
  ]::varchar(40)[]
);
