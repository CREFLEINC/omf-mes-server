-- 검사 기준의 불량코드 목록(사용자 결정 2026-12-09) — IQC·OQC 결과 입력 화면이 고를 코드를 좁히는 데만 쓴다. 저장 검증에는 쓰지 않는다.
-- 버전이 아니라 기준에 둔다 — 코드 하나를 더할 때 새 버전을 만들지 않는다. 고른 코드는 불량 기록에 남아 버전별 이력이 필요 없다.
CREATE TABLE quality.inspection_plan_defect_code (
    inspection_plan_defect_code_id bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    inspection_plan_id             bigint      NOT NULL REFERENCES quality.inspection_plan (inspection_plan_id) ON DELETE CASCADE,
    defect_code_id                 bigint      NOT NULL REFERENCES quality.defect_code (defect_code_id),
    created_at                     timestamptz NOT NULL DEFAULT clock_timestamp(),
    created_by                     bigint,
    CONSTRAINT uq_inspection_plan_defect_code UNIQUE (inspection_plan_id, defect_code_id)
);
COMMENT ON TABLE quality.inspection_plan_defect_code IS '검사 기준 ↔ 상세 불량코드(N:M). 기준 수정이 통째로 바꾼다. 상세 코드만 — 대분류를 막는 것은 서버 검사';

CREATE INDEX ix_inspection_plan_defect_code_code ON quality.inspection_plan_defect_code (defect_code_id);
