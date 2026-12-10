-- 자동 보충을 생산 창고마다 웹에서 켜고 끈다(사용자 결정 2026-12-10). 환경값 REPLENISHMENT_ENABLED 는 서버 전체 비상 스위치로 남는다.
-- 기본은 꺼짐 — 배포해도 누가 켜기 전에는 정해진 시각 실행이 돌지 않는다. 배포 중 옛 코드는 새 칸을 보지 않는다.
ALTER TABLE logistics.replenishment_warehouse_setting
    ADD COLUMN auto_enabled    boolean NOT NULL DEFAULT false,
    ADD COLUMN auto_from       date,
    ADD COLUMN auto_changed_at timestamptz,
    ADD COLUMN auto_changed_by bigint,
    ADD CONSTRAINT ck_replenishment_warehouse_setting_auto CHECK (auto_enabled = (auto_from IS NOT NULL));

COMMENT ON COLUMN logistics.replenishment_warehouse_setting.auto_enabled IS '정해진 시각 실행을 켰는가. 행이 없는 생산 창고는 꺼짐';
COMMENT ON COLUMN logistics.replenishment_warehouse_setting.auto_from IS
    '이 공장 현지 날짜부터 정해진 시각에 돈다. 「지금 한 번 실행하고 내일부터」·「내일부터」는 내일. 꺼지면 NULL';
COMMENT ON COLUMN logistics.replenishment_warehouse_setting.auto_changed_at IS '마지막으로 켜거나 끈 일시';
COMMENT ON COLUMN logistics.replenishment_warehouse_setting.auto_changed_by IS '마지막으로 켜거나 끈 계정(app_user)';

-- 켜고 끈 일 · 실행 시각을 바꾼 일 — 실행 기록과 함께 시간순으로 본다(「실행이 안 됐다」 때 꺼져 있었는지).
CREATE TABLE logistics.replenishment_setting_change (
    replenishment_setting_change_id bigserial   PRIMARY KEY,
    warehouse_id                    bigint      NOT NULL REFERENCES mdm.warehouse(warehouse_id),
    change_code                     varchar(10) NOT NULL,
    start_code                      varchar(10),
    auto_from                       date,
    run_time_before                 varchar(5),
    run_time_after                  varchar(5),
    changed_at                      timestamptz NOT NULL DEFAULT clock_timestamp(),
    changed_by                      bigint,
    CONSTRAINT ck_replenishment_setting_change_code CHECK (
        (change_code = 'AUTO_ON' AND start_code IN ('TODAY', 'TOMORROW', 'NOW') AND auto_from IS NOT NULL)
        OR (change_code = 'AUTO_OFF' AND start_code IS NULL AND auto_from IS NULL)
        OR (change_code = 'RUN_TIME' AND start_code IS NULL AND auto_from IS NULL)
    )
);

CREATE INDEX ix_replenishment_setting_change_warehouse ON logistics.replenishment_setting_change (warehouse_id, changed_at DESC);

COMMENT ON TABLE logistics.replenishment_setting_change IS '생산 창고 자동 보충 설정을 바꾼 기록 — 켬 · 끔 · 실행 시각 변경.';
COMMENT ON COLUMN logistics.replenishment_setting_change.change_code IS 'AUTO_ON | AUTO_OFF | RUN_TIME';
COMMENT ON COLUMN logistics.replenishment_setting_change.start_code IS '켤 때 고른 시작 — TODAY | TOMORROW | NOW(지금 한 번 실행하고 내일부터)';
COMMENT ON COLUMN logistics.replenishment_setting_change.run_time_before IS '바꾸기 전 창고 실행 시각. NULL = 공장 기본';
COMMENT ON COLUMN logistics.replenishment_setting_change.run_time_after IS '바꾼 뒤 창고 실행 시각. NULL = 공장 기본';
