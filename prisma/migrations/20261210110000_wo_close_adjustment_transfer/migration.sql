-- W/O 자재 넘김(사용자 결정 2026-12-10) — 라인에 남은 자재 LOT 을 같은 라인의 다음 W/O 로 넘긴다.
-- 재고를 움직이지 않는 기록이라 소모 조정에 종류 하나(TRANSFER)와 받는 W/O 칸을 더한다. 보낸 W/O 는 현장 반납·폐기처럼
-- 실제 소모에서 빠지고, 받은 W/O 는 출고처럼 더해진다.
-- 기존 행은 받는 W/O 가 비어 옛 뜻 그대로다. 배포 중 옛 코드는 넘김 행을 만들지 않는다.
ALTER TABLE production.work_order_close_adjustment
    ADD COLUMN to_work_order_id bigint,
    ADD CONSTRAINT work_order_close_adjustment_to_work_order_id_fkey
        FOREIGN KEY (to_work_order_id) REFERENCES production.work_order (work_order_id),
    DROP CONSTRAINT ck_wo_close_adjustment_kind,
    ADD CONSTRAINT ck_wo_close_adjustment_kind
        CHECK (kind_code IN ('FIELD_RETURN', 'SCRAP', 'FILL', 'INPUT_CONFIRM', 'PRODUCTION_LOT_RETURN', 'TRANSFER')),
    ADD CONSTRAINT ck_wo_close_adjustment_transfer
        CHECK ((kind_code = 'TRANSFER') = (to_work_order_id IS NOT NULL)
               AND (to_work_order_id IS NULL OR to_work_order_id <> work_order_id));

-- LOT 하나는 한 번에 W/O 한 곳으로만 넘긴다 — 둘로 나누면 창고 반납 때 어느 W/O 것인지 가릴 수 없다.
CREATE UNIQUE INDEX uq_wo_close_adjustment_live_transfer
    ON production.work_order_close_adjustment (work_order_id, lot_id)
    WHERE kind_code = 'TRANSFER' AND cancelled_at IS NULL;

-- 받은 W/O 의 셈이 이 칸으로 읽는다.
CREATE INDEX ix_wo_close_adjustment_to
    ON production.work_order_close_adjustment (to_work_order_id)
    WHERE to_work_order_id IS NOT NULL;

COMMENT ON COLUMN production.work_order_close_adjustment.to_work_order_id IS
    '넘김(TRANSFER)을 받는 W/O — 그 밖의 종류는 비어 있다';
