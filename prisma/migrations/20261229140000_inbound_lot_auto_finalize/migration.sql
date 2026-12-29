-- 입하 LOT 자동 최종 마감(사용자 결정 2026-12-29 · client#3172) — 끝난 다음 날 시스템이 최종 마감한다. 공장마다 켠다(정책이 없으면 꺼짐).
-- ⭐ forward-only — 새 표·칸·코드값만 더한다.

-- 1) 시도 기록 — 러너가 건너뛴 입하 LOT 마다 마지막 시도 한 줄(회차마다 덮어씀). W/O 의 work_order_auto_finalize_attempt 와 같은 모양이다.
-- ⚠ 입하 LOT 외래 키를 걸지 않는다 — 키 검사가 행 잠금을 기다려, 잡혀 있어 건너뛴(LOCKED) 시도를 남기다 러너가 멈춘다.
CREATE TABLE trace.inbound_lot_auto_finalize_attempt (
    inbound_lot_id bigint        PRIMARY KEY,
    attempted_at   timestamptz   NOT NULL,
    result_code    varchar(20)   NOT NULL,
    reason_codes   varchar(30)[] NOT NULL DEFAULT '{}',
    error_message  varchar(500),
    CONSTRAINT ck_inbound_lot_auto_finalize_attempt_result CHECK (result_code IN ('BLOCKED', 'LOCKED', 'ERROR'))
);
COMMENT ON TABLE trace.inbound_lot_auto_finalize_attempt IS
  '자동 최종 마감 러너가 건너뛴 입하 LOT 의 마지막 시도 — 회차마다 덮어쓴다';
COMMENT ON COLUMN trace.inbound_lot_auto_finalize_attempt.result_code IS
  'BLOCKED 사람이 볼 이유가 있음(reason_codes) · LOCKED 다른 작업이 입하 LOT 을 잡고 있어 건너뜀 · ERROR 예상 못 한 오류(error_message)';
COMMENT ON COLUMN trace.inbound_lot_auto_finalize_attempt.reason_codes IS
  'BLOCKED 의 이유 — CUSTOMS_NOT_FOUND · CUSTOMS_MULTIPLE · CUSTOMS_ERP_ERROR · UNALLOCATED_REMAINS';

-- 2) P/O 없는 수량을 사람이 확인한 기록 — 확인한 수량이 지금 남은 수량과 같을 때만 시스템이 최종 마감한다.
ALTER TABLE trace.inbound_lot
    ADD COLUMN unallocated_confirmed_qty numeric(20,6),
    ADD COLUMN unallocated_confirmed_at  timestamptz,
    ADD COLUMN unallocated_confirmed_by  bigint;
COMMENT ON COLUMN trace.inbound_lot.unallocated_confirmed_qty IS
  '사람이 확인한 P/O 없는 수량 — ERP 로 가지 않는 것을 알고 최종 마감해도 된다는 뜻. 남은 수량이 달라지면 확인이 풀린 것으로 본다';

-- 3) 운영 정책 코드 — 시드가 아니라 마이그인 이유: 배포는 migrate deploy 만 돈다(20261116120000 선례).
INSERT INTO mdm.code_value (code_group_id, code, code_name, display_order, name_ko, name_vi)
SELECT cg.code_group_id, 'INBOUND_LOT_AUTO_FINALIZE_DAYS', '입하 LOT 자동 최종 마감 일수', 220,
       '입하 LOT 자동 최종 마감 일수', 'Số ngày tự động chốt cuối cùng LOT nhập hàng'
  FROM mdm.code_group cg
 WHERE cg.group_code = 'OPERATION_POLICY'
ON CONFLICT (code_group_id, code) DO NOTHING;
