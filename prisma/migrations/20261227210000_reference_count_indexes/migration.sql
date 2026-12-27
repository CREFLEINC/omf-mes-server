-- 기준정보 상세의 사용 건수가 탈 색인이다. 거의 안 쓰인 공정·위치·교대·금형은 1,000건에서 멈추지 못해, 색인이 없으면 표를 끝까지 읽는다.
-- 표와 값은 바꾸지 않는다. 자재 투입 361만 줄이 든 시험 DB 에서 하나 만드는 데 1.7초 안이다(그동안 그 표에 쓰는 요청은 기다린다).
CREATE INDEX ix_material_consumption_actual_process ON production.material_consumption (actual_use_process_id) WHERE actual_use_process_id IS NOT NULL;
CREATE INDEX ix_lot_status_event_location ON trace.lot_status_event (location_id) WHERE location_id IS NOT NULL;
CREATE INDEX ix_production_result_shift ON production.production_result (shift_id) WHERE shift_id IS NOT NULL;
CREATE INDEX ix_production_result_mold ON production.production_result (mold_id) WHERE mold_id IS NOT NULL;
