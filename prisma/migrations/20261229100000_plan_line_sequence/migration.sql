-- 라인마다 만드는 순서와 준비·중단 시간(사용자 결정 2026-12-29) — 한 라인·날·교대에 계획을 여럿 두고, 예상 시작·종료를 순서대로 낸다.
-- 빈 칸만 더한다. 옛 코드가 넣은 계획과 이미 있던 계획은 순서가 NULL 이다 — 읽는 쪽이 순서 있는 계획 뒤에 계획 id 순으로 둔다.
-- 순서에 유일 제약은 걸지 않는다: W/O 가 모두 취소된 계획은 번호를 쥔 채 순서에서 빠지는데, 그 판정이 W/O 상태에 달려 있어 색인 조건에 적지 못한다(plan-slot.ts 와 같은 까닭).
ALTER TABLE planning.production_plan
    ADD COLUMN line_sequence_no integer,
    ADD COLUMN setup_minutes integer,
    ADD CONSTRAINT ck_production_plan_line_sequence CHECK (line_sequence_no IS NULL OR line_sequence_no >= 1),
    ADD CONSTRAINT ck_production_plan_setup_minutes CHECK (setup_minutes IS NULL OR setup_minutes BETWEEN 0 AND 1440);

COMMENT ON COLUMN planning.production_plan.line_sequence_no IS
    '같은 라인·계획일·교대 안에서 만드는 순서(1부터). NULL 은 순서를 정하지 않음';
COMMENT ON COLUMN planning.production_plan.setup_minutes IS
    '이 계획을 시작하기 전 준비 시간(분) — 금형 교체·퍼징·모델 교체의 합. 0 은 준비 없음, NULL 은 사람이 정하지 않음(기준값으로 계산)';

ALTER TABLE mdm.production_line
    ADD COLUMN expected_stop_pct numeric(5, 2),
    ADD CONSTRAINT ck_production_line_expected_stop CHECK (expected_stop_pct IS NULL OR (expected_stop_pct >= 0 AND expected_stop_pct < 100));

COMMENT ON COLUMN mdm.production_line.expected_stop_pct IS
    '생산 중 멈출 것으로 보는 시간의 비율(%) — 휴식·준비 시간을 뺀 가동 시간에서 뺀다. NULL 은 정하지 않음(빼지 않는다)';
