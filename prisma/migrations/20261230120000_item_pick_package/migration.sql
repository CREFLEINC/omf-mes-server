-- PDA 작업자가 피킹하면서 품목의 소포장 크기를 등록한다(사용자 승인 2026-12-30).
-- 소포장 크기는 「LOT 기본 크기 ÷ LOT 당 패키징 수량」으로 구하는데, LOT 기본 크기가 없거나 나누어떨어지지 않으면 적을 자리가 없다.
-- LOT 기본 크기는 입하 LOT 을 나누는 값이라 소포장 때문에 채우거나 바꿀 수 없어 크기를 바로 적는 칸을 둔다.
ALTER TABLE mdm.item
    ADD COLUMN pick_package_qty    app.qty_t,
    ADD COLUMN pick_package_uom_id bigint REFERENCES mdm.uom (uom_id),
    ADD CONSTRAINT ck_item_pick_package CHECK (
        (pick_package_qty IS NULL AND pick_package_uom_id IS NULL)
        OR (pick_package_qty IS NOT NULL AND pick_package_qty > 0 AND pick_package_uom_id IS NOT NULL));

COMMENT ON COLUMN mdm.item.pick_package_qty IS
    '소포장 크기(재고 단위) — LOT 기본 크기로 나타낼 수 없을 때만 적는다. LOT 당 패키징 수량이 있으면 그쪽을 쓴다';
COMMENT ON COLUMN mdm.item.pick_package_uom_id IS '소포장 단위. pick_package_qty 와 함께 있거나 함께 비어 있다';
