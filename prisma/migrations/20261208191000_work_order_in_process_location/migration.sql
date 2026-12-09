-- W/O 의 재공 위치 — 채워져 있으면 실적이 그 위치에 생산 LOT 재고를 잡는다(사용자 결정 2026-12-08).
-- 비어 있으면 지금처럼 실적은 재고를 만들지 않는다. 기존 행은 모두 NULL 이고, 배포(릴리스)가 채운다.
-- ⚠ default_wip_location_id(W/O 출고 자재의 라인 도착 위치 · #362 로 쓰지 않음)와 뜻이 달라 다시 쓰지 않는다.
ALTER TABLE production.work_order
  ADD COLUMN in_process_location_id bigint REFERENCES mdm.location(location_id);
COMMENT ON COLUMN production.work_order.in_process_location_id IS
  '재공 위치 — 실적이 생산 LOT 재고를 잡는 재공창고 위치. NULL 이면 실적이 재고를 만들지 않는다';
CREATE INDEX ix_work_order_in_process_location ON production.work_order (in_process_location_id);
