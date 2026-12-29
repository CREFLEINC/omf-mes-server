-- 자재 LOT 은 박스마다가 아니라 입하 품목·등록 줄마다 1개로 만들고 박스는 개수로 센다(사용자 결정 2026-12-29 · client#3200).
ALTER TABLE mdm.item
    ADD COLUMN box_numbered boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN mdm.item.box_numbered IS
    '참이면 박스마다 자재 LOT 을 만든다(박스마다 라벨이 붙는 품목). 거짓이면 LOT 하나에 박스 수를 적는다';

-- 마지막 박스는 덜 찰 수 있어 「박스 수 × 박스당 수량 = LOT 수량」을 요구하지 않는다(소포장 ck_lot_package 와 다르다).
ALTER TABLE trace.lot
    ADD COLUMN box_count   int,
    ADD COLUMN qty_per_box app.qty_t,
    ADD CONSTRAINT ck_lot_box CHECK (
        (box_count IS NULL AND qty_per_box IS NULL)
        OR (box_count IS NOT NULL AND qty_per_box IS NOT NULL AND box_count > 0 AND qty_per_box > 0));

COMMENT ON COLUMN trace.lot.box_count IS '만들 때의 박스 수. 이 칸이 생기기 전 LOT 과 박스당 수량을 모르는 품목은 NULL';
COMMENT ON COLUMN trace.lot.qty_per_box IS '박스당 수량(LOT 단위)';
