-- 실적 취소(사용자 결정 2026-12-21) — 원본을 지우지 않고 다섯 수량이 모두 0 인 정정 행을 덧붙인다.
-- 수량 합 0 은 정정 행에만 허용한다. 정정 API 는 여전히 모두 0 을 거절하므로 합 0 인 행은 취소로만 생긴다.
ALTER TABLE production.production_result DROP CONSTRAINT ck_production_result_nonzero;
ALTER TABLE production.production_result ADD CONSTRAINT ck_production_result_nonzero CHECK (
  good_qty + defect_qty + hold_qty + scrap_qty + rework_qty > 0 OR corrects_production_result_id IS NOT NULL
);
