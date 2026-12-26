-- 품목 단위 지시서(사용자 결정 2026-12-26) — 지시서에는 품목과 남은 수량만 두고, 피킹 줄은 작업자가 LOT 을 찍을 때 생긴다.
-- 재고가 없어도 지시서를 내고, 나중에 들어온 자재를 같은 지시서에서 집는다.
-- 하위 호환: 기본값이 있는 칸을 더하기만 한다 — 옛 코드가 만든 지시서는 지금처럼 줄 단위다.
ALTER TABLE logistics.picking_order
    ADD COLUMN item_level boolean NOT NULL DEFAULT false,
    ADD CONSTRAINT ck_picking_order_item_level CHECK (NOT (item_level AND whole_lot));
COMMENT ON COLUMN logistics.picking_order.item_level IS '품목 단위 지시서 — 피킹 줄은 LOT 을 찍을 때 생긴다. 통째 지시서(whole_lot)와 함께 쓰지 않는다';
