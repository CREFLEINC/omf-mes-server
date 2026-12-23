-- 투입 스캔이 만든 자동 기록 표시(사용자 결정 2026-12-23). 다른 작업지시로 출고된 봉지를 스캔하면 서버가 두 작업지시의 봉지를 서로 바꾸고(이관),
-- 출고하지 않은 생산 창고 봉지를 스캔하면 그 봉지를 출고하고 안 쓴 봉지를 그만큼 반납한다.
-- NULL 허용이라 배포 중 옛 코드가 그대로 쓴다.
ALTER TABLE production.work_order_close_adjustment
    ADD COLUMN auto_consumption_id bigint
        CONSTRAINT fk_wo_close_adjustment_auto_consumption REFERENCES production.material_consumption (material_consumption_id);
COMMENT ON COLUMN production.work_order_close_adjustment.auto_consumption_id IS
    '이 이관을 만든 투입. 사람이 한 이관은 비어 있다';
ALTER TABLE logistics.goods_issue
    ADD COLUMN auto_consumption_id bigint
        CONSTRAINT fk_goods_issue_auto_consumption REFERENCES production.material_consumption (material_consumption_id);
COMMENT ON COLUMN logistics.goods_issue.auto_consumption_id IS '이 출고를 만든 투입. 사람이 한 출고는 비어 있다';
CREATE INDEX ix_goods_issue_auto_consumption ON logistics.goods_issue (auto_consumption_id) WHERE auto_consumption_id IS NOT NULL;
ALTER TABLE production.material_return
    ADD COLUMN auto_consumption_id bigint
        CONSTRAINT fk_material_return_auto_consumption REFERENCES production.material_consumption (material_consumption_id);
COMMENT ON COLUMN production.material_return.auto_consumption_id IS '이 반납을 만든 투입. 사람이 한 반납은 비어 있다';
CREATE INDEX ix_material_return_auto_consumption ON production.material_return (auto_consumption_id) WHERE auto_consumption_id IS NOT NULL;
-- 같은 봉지가 두 작업지시 사이를 여러 번 오갈 수 있다 — 「한 번에 한 곳으로만」은 사람이 한 이관에만 건다.
DROP INDEX production.uq_wo_close_adjustment_live_transfer;
CREATE UNIQUE INDEX uq_wo_close_adjustment_live_transfer
    ON production.work_order_close_adjustment (work_order_id, lot_id)
    WHERE kind_code = 'TRANSFER' AND cancelled_at IS NULL AND auto_consumption_id IS NULL;
CREATE INDEX ix_wo_close_adjustment_auto_consumption
    ON production.work_order_close_adjustment (auto_consumption_id) WHERE auto_consumption_id IS NOT NULL;
