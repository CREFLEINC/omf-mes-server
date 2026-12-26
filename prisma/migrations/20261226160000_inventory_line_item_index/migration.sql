-- 수불 줄을 품목으로 찾는 색인(사용자 승인 2026-12-26 — 재고 조회 화면 개선).
-- 재고 화면의 수불 이력은 「이 품목의 줄」을 영업일 범위로 읽는데, 줄 표에는 LOT · 창고 · 위치 색인만 있어 품목으로 찾으면 표를 다 훑는다.
-- ix_inventory_line_lot (lot_id, business_date DESC) 와 같은 모양이다. 지우거나 바꾸는 것은 없다.
CREATE INDEX ix_inventory_line_item
    ON inventory.inventory_transaction_line (item_id, business_date DESC);
