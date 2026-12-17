-- 이관 받은 LOT 자동 투입(사용자 결정 2026-12-17) — 받는 W/O 의 작업 시작(또는 진행 중 W/O 로 이관하는 순간)에 서버가 기록하는 투입의 길.
-- 더하기만 한다 — 옛 코드는 이 값을 쓰지 않는다.
ALTER TABLE production.material_consumption
    DROP CONSTRAINT ck_material_consumption_input_path,
    ADD CONSTRAINT ck_material_consumption_input_path CHECK (input_path_code IS NULL OR input_path_code IN ('SCAN', 'LIST', 'ADMIN_CONFIRM', 'TRANSFER'));
COMMENT ON COLUMN production.material_consumption.input_path_code IS
  '투입 길(피처 018) — SCAN · LIST · ADMIN_CONFIRM(관리자 확인 — 작업자 없이 계정·사유) · TRANSFER(이관 받은 LOT 자동 투입). NULL 은 018 전 기록·백플러시';
