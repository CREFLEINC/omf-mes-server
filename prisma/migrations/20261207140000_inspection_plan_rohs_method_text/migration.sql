-- 검사 기준 운영 조건 두 칸(사용자 결정 2026-12-07 · 클라이언트 요청).
-- 하위 호환: 옛 코드는 두 칸을 모른다 — 기준 INSERT 는 기본값(true), 버전 INSERT 는 NULL 이 들어간다.
ALTER TABLE quality.inspection_plan ADD COLUMN rohs_flag boolean NOT NULL DEFAULT true;

COMMENT ON COLUMN quality.inspection_plan.rohs_flag IS
    'RoHS 대상(Y/N) — 기준 단위. 기본 Y. 기록용이고 판정에 쓰지 않는다(사용자 결정 2026-12-07).';

ALTER TABLE quality.inspection_plan_version ADD COLUMN inspection_method_text varchar(200);

COMMENT ON COLUMN quality.inspection_plan_version.inspection_method_text IS
    '검사 방법 글(예: Kiểm tra bằng mắt) — 버전 단위. 신규 버전 발행 · 기준 복사가 옮긴다(사용자 결정 2026-12-07).';
