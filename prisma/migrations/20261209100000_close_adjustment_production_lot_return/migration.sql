-- 소모 조정 종류에 「남은 생산 LOT 되돌림」(PRODUCTION_LOT_RETURN)을 더한다(사용자 결정 2026-12-09).
-- 재공에서 바로 투입받고 쓰지 않은 반제품을 재고로 되돌리는 기록이라 늘 원장이 있다(채움은 차감했을 때만).
-- 옛 값만 쓰는 코드는 넓어진 제약을 그대로 지킨다(블루-그린 안전).
ALTER TABLE production.work_order_close_adjustment
    DROP CONSTRAINT ck_wo_close_adjustment_kind,
    ADD CONSTRAINT ck_wo_close_adjustment_kind
        CHECK (kind_code IN ('FIELD_RETURN', 'SCRAP', 'FILL', 'INPUT_CONFIRM', 'PRODUCTION_LOT_RETURN')),
    DROP CONSTRAINT ck_wo_close_adjustment_posting,
    ADD CONSTRAINT ck_wo_close_adjustment_posting CHECK (
        ((kind_code = 'FILL' AND stock_posted) OR kind_code = 'PRODUCTION_LOT_RETURN') = (inventory_transaction_id IS NOT NULL)
        AND (inventory_transaction_id IS NULL) = (posting_business_date IS NULL));

COMMENT ON COLUMN production.work_order_close_adjustment.kind_code IS
  'FIELD_RETURN 현장 반납(재고 안 움직임) · SCRAP 사용 후 폐기(재고 안 움직임, 사유 필수) · FILL 채움(재고 차감 또는 재고 미확인) · INPUT_CONFIRM 투입 확인(수량 없음, 사유 필수) · PRODUCTION_LOT_RETURN 남은 생산 LOT 되돌림(재공에서 바로 투입받고 쓰지 않은 양을 재고로 되돌린다)';
COMMENT ON COLUMN production.work_order_close_adjustment.inventory_transaction_id IS
  '채움 차감 원장 또는 남은 생산 LOT 되돌림 원장 — 취소 때 이 원장을 역전기한다';
