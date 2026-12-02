-- 생산계획 교대(사용자 2026-12-02) — 라인이 있는 계획은 교대를 가진다. 「한 라인·한 날·한 교대에 살아 있는 계획 하나」는
-- 서버가 칸 잠금과 검사로 막는다 — 살아 있음이 W/O·ERP W/O 상태에 달려 있어 유일 색인으로 적지 못한다.
ALTER TABLE planning.production_plan
  ADD COLUMN planned_shift_id bigint REFERENCES mdm.shift (shift_id);

COMMENT ON COLUMN planning.production_plan.planned_shift_id IS '계획 교대 — 라인(planned_line_id)이 있으면 있어야 하고 없으면 비운다(서버 검사). W/O 전개가 교대와 계획 시각의 기준으로 쓴다';

-- 칸(라인·날·교대)의 계획을 찾는다.
CREATE INDEX ix_production_plan_line_shift
  ON planning.production_plan (planned_line_id, plan_date, planned_shift_id)
  WHERE planned_line_id IS NOT NULL;

-- 옛 계획: 라인이 있으면 그 공장의 첫 교대(사용 중 · 시작 시각이 가장 이른 것). 사용 중 교대가 없는 공장의 계획은 빈 채로 둔다.
UPDATE planning.production_plan p
   SET planned_shift_id = (SELECT s.shift_id FROM mdm.shift s
                            WHERE s.plant_id = o.plant_id AND s.is_active
                            ORDER BY s.start_time, s.shift_id LIMIT 1)
  FROM planning.production_order o
 WHERE o.production_order_id = p.production_order_id
   AND p.planned_line_id IS NOT NULL;
