-- 금형 사용 캐비티 수(사용자 2026-12-02) — 캐비티 4개 금형의 한쪽이 막혀 3개만 나오는 경우를 마스터에 적는다.
-- 계획의 기준 수량(표준 C/T 동안 만드는 수량)이 이 값을 쓴다. NULL = 캐비티 전부 사용 — 줄이지 않은 금형은 캐비티 수를 고치면 따라간다.
-- NULL 칸만 더한다(forward-only) — 배포 중 옛 코드가 금형을 등록해도 깨지지 않는다.
ALTER TABLE mdm.mold
    ADD COLUMN active_cavity_count integer,
    ADD COLUMN active_cavity_reason varchar(200),
    ADD CONSTRAINT ck_mold_active_cavity CHECK (active_cavity_count IS NULL OR active_cavity_count BETWEEN 1 AND cavity_count);
COMMENT ON COLUMN mdm.mold.active_cavity_count IS '사용 캐비티 수 — NULL 이면 캐비티 전부(cavity_count). 캐비티 수와 같은 값은 NULL 로 저장한다';
COMMENT ON COLUMN mdm.mold.active_cavity_reason IS '사용 캐비티를 줄인 까닭(자유 입력)';
