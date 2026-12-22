-- 자동 최종 마감 시도 기록(사용자 결정 2026-12-22) — 러너가 건너뛴 W/O 마다 마지막 시도 한 줄. 관리웹이 「왜 자동으로 안 됐나」를 보인다.
-- ⭐ forward-only — 새 표만 더한다.

-- W/O 하나에 한 줄 — 회차마다 덮어쓴다. 최종 마감되면 그 줄은 더 읽지 않는다(최종 마감 표가 방식 AUTO 를 남긴다).
-- ⚠ W/O 외래 키를 걸지 않는다 — 키 검사가 W/O 행 잠금(FOR KEY SHARE)을 기다려서, W/O 가 잡혀 있어 건너뛴(LOCKED) 시도를 남기지 못하고 러너가 멈춘다.
CREATE TABLE production.work_order_auto_finalize_attempt (
    work_order_id  bigint        PRIMARY KEY,
    attempted_at   timestamptz   NOT NULL,
    result_code    varchar(20)   NOT NULL,
    reason_codes   varchar(30)[] NOT NULL DEFAULT '{}',
    error_message  varchar(500),
    CONSTRAINT ck_work_order_auto_finalize_attempt_result CHECK (result_code IN ('BLOCKED', 'LOCKED', 'ERROR'))
);
COMMENT ON TABLE production.work_order_auto_finalize_attempt IS
  '자동 최종 마감 러너가 건너뛴 W/O 의 마지막 시도 — 회차마다 덮어쓴다';
COMMENT ON COLUMN production.work_order_auto_finalize_attempt.result_code IS
  'BLOCKED 막힌 이유가 있음(reason_codes) · LOCKED 다른 작업이 W/O 를 잡고 있어 건너뜀 · ERROR 예상 못 한 오류(error_message)';
COMMENT ON COLUMN production.work_order_auto_finalize_attempt.reason_codes IS
  'BLOCKED 의 이유 — CONSUMPTION_SURPLUS · CONSUMPTION_SHORTAGE · UOM_UNCONVERTIBLE · INPUT_UNCONFIRMED · RETURN_NOT_RECEIVED · ISSUE_CANCEL_PENDING · WIP_INPUT_SHORTAGE · OPEN_SESSION';
