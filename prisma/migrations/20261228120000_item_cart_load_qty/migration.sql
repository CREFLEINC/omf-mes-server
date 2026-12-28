-- 대차로 나르는 자재는 자재 창고 요청 수량을 대차 한 대 단위로 올린다(사용자 결정 2026-12-28 · 필요 321 EA → 24 EA 씩 14대 = 336 EA).
-- 소포장(LOT 기본 크기 ÷ 패키징 수량)은 피킹·출고의 LOT 분할이 쓰므로 섞지 않고 칸을 따로 둔다.
ALTER TABLE mdm.item
    ADD COLUMN cart_load_qty app.qty_t,
    ADD CONSTRAINT ck_item_cart_load_qty CHECK (cart_load_qty IS NULL OR cart_load_qty > 0);

COMMENT ON COLUMN mdm.item.cart_load_qty IS
    '대차 한 대에 싣는 수량(재고 단위). 있으면 자재 창고 요청 수량을 소포장 대신 이 배수로 올린다. 대차를 쓰지 않으면 NULL';

-- 요청을 만들 때의 값을 줄에 남긴다 — 품목 값을 바꿔도 이미 만든 요청의 표시는 그대로다.
-- 대차로 올린 줄은 required_qty 만 있고 package_qty 는 비므로, 둘을 묶던 제약을 넓힌다(옛 코드가 쓰는 줄은 그대로 통과한다).
ALTER TABLE logistics.material_issue_request_line
    ADD COLUMN cart_load_qty app.qty_t,
    DROP CONSTRAINT ck_material_issue_line_package_fit,
    ADD CONSTRAINT ck_material_issue_line_package_fit CHECK (
        (package_qty IS NULL OR (package_qty > 0 AND required_qty IS NOT NULL))
        AND (required_qty IS NULL OR (required_qty > 0 AND num_nonnulls(package_qty, cart_load_qty) > 0))
        AND (cart_load_qty IS NULL OR (cart_load_qty > 0 AND package_qty IS NULL))
    );

COMMENT ON COLUMN logistics.material_issue_request_line.cart_load_qty IS
    '요청을 만들 때 품목의 대차 적재 수량(재고 단위). 올림이 없던 줄에도 남는다. 대차를 쓰지 않는 품목·이 기능 전 줄은 NULL';
COMMENT ON COLUMN logistics.material_issue_request_line.required_qty IS
    '소포장 또는 대차 배수로 맞추기 전 필요 수량(재고 단위). 맞추지 않은 줄은 NULL';
