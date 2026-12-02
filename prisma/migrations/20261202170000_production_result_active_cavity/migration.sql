-- OEE 성능 = 사용 캐비티 기준(사용자 2026-12-02 「캐비티 사용으로 계산해」) — 실적에 그때 금형의 사용 캐비티를 남긴다.
-- 금형을 고쳐 사용 캐비티를 되돌려도 지난 기간 OEE 가 다시 계산되지 않게. 등록 때 복사하고 정정은 원래 값을 잇는다.
-- NULL 칸만 더한다(forward-only). NULL = 금형 없는 실적 또는 이 칸 전에 등록된 실적(그때는 금형의 지금 값으로 계산).
ALTER TABLE production.production_result
    ADD COLUMN mold_active_cavity_count integer,
    ADD CONSTRAINT ck_production_result_active_cavity CHECK (mold_active_cavity_count IS NULL OR mold_active_cavity_count >= 1);
COMMENT ON COLUMN production.production_result.mold_active_cavity_count IS '실적 때 금형(mold_id)의 사용 캐비티 수 — OEE 성능의 이상 시간 = C/T × 수량 ÷ 이 값';
