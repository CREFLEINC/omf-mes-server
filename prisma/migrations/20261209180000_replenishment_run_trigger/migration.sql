-- 자동 보충 「지금 실행」(피처 004 · omf-all-around#230 후속). 실행 기록에 실행 방식을 더하고, 하루 한 번 제약은
-- 정해진 시각 실행에만 남긴다 — 수동 실행은 같은 날 여러 번 돈다.
-- 기존 행은 기본값 SCHEDULED 로 옛 뜻 그대로다. 배포 중 옛 코드는 수동 기록을 만들지 않고 넣는 행이 기본값을 받아 함께 산다.
ALTER TABLE logistics.replenishment_run
    ADD COLUMN trigger_code varchar(10) NOT NULL DEFAULT 'SCHEDULED',
    ADD COLUMN triggered_by bigint,
    ADD CONSTRAINT ck_replenishment_run_trigger CHECK (
        (trigger_code = 'SCHEDULED' AND triggered_by IS NULL)
        OR (trigger_code = 'MANUAL' AND triggered_by IS NOT NULL)
    );

-- 이름은 그대로 둔다 — 러너가 이 유일 위반으로 「다른 러너가 먼저 돌았다」를 가른다.
ALTER TABLE logistics.replenishment_run DROP CONSTRAINT uq_replenishment_run_warehouse_date;
CREATE UNIQUE INDEX uq_replenishment_run_warehouse_date
    ON logistics.replenishment_run (warehouse_id, run_date)
    WHERE trigger_code = 'SCHEDULED';

COMMENT ON TABLE logistics.replenishment_run IS
    '생산 창고별 자동 보충 실행 기록. 정해진 시각 실행은 (창고, 날짜) 하루 한 번, 수동 실행은 여러 번.';
COMMENT ON COLUMN logistics.replenishment_run.trigger_code IS 'SCHEDULED(정해진 시각 러너) | MANUAL(관리웹 지금 실행)';
COMMENT ON COLUMN logistics.replenishment_run.triggered_by IS '수동 실행한 계정(app_user). 정해진 시각 실행은 NULL';
