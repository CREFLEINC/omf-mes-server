-- 생산 창고 OQC 에서 뺀 불량을 W/O 마다 불량 LOT 하나에 모은다(사용자 결정 2026-12-26) — 불량 LOT 하나에 뺀 기록이 여러 줄이다.
-- 하위 호환: 제약을 푸는 것뿐이고, 옛 코드는 뺀 기록을 판정(uq_lot_oqc_removal_result)으로만 찾는다.
ALTER TABLE quality.lot_oqc_removal DROP CONSTRAINT uq_lot_oqc_removal_defect_lot;
CREATE INDEX ix_lot_oqc_removal_defect_lot ON quality.lot_oqc_removal (defect_lot_id);
COMMENT ON COLUMN quality.lot_oqc_removal.defect_lot_id IS '뺀 불량을 담은 불량 LOT(원천 OQC_REMOVAL_SPLIT) — 같은 W/O 의 판정 여럿이 한 LOT 에 모인다';
