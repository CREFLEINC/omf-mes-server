-- 금형 확인(사용자 결정 2026-12-26) — POP·PDA 가 계획 금형을 스캔해 확인한 때와 그 단말·작업자.
-- mold_id 는 작업 시작 때 POP 이 계획 금형을 그대로 올려 처음부터 차 있어서, 그것만으로는 스캔해 확인했는지 알 수 없다.
-- 칸을 더하기만 해 옛 코드와 함께 산다. 기존 세션은 NULL(확인 기록 없음)로 남긴다.
ALTER TABLE production.work_session
    ADD COLUMN mold_confirmed_at timestamptz(6),
    ADD COLUMN mold_confirmed_terminal_id bigint REFERENCES mdm.terminal(terminal_id),
    ADD COLUMN mold_confirmed_worker_id bigint REFERENCES mdm.worker(worker_id);
COMMENT ON COLUMN production.work_session.mold_confirmed_at IS
    '계획 금형을 스캔해 확인한 시각(단말 시계). 확인하지 않았으면 NULL';
COMMENT ON COLUMN production.work_session.mold_confirmed_terminal_id IS '금형을 확인한 단말(POP·PDA)';
COMMENT ON COLUMN production.work_session.mold_confirmed_worker_id IS '금형을 확인한 작업자(X-Worker-No)';
