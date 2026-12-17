-- W/O 상세의 「같은 설비 앞 작업 금형」(previousMoldId · 사용자 결정 2026-12-17) — 설비의 가장 최근 세션을 찾는다.
CREATE INDEX ix_work_session_equipment_started ON production.work_session (equipment_id, started_at DESC) WHERE equipment_id IS NOT NULL;
