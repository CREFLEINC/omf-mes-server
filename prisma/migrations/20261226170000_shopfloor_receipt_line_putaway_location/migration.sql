-- 생산창고 입고 때 줄마다 위치까지 받는다(사용자 승인 2026-12-26) — 위치를 받은 줄은 적치 대기를 거치지 않고 그 위치 재고가 되며 적치 지시가 없다.
-- 비어 있으면 전표의 도착 위치(적치 대기 · 창고 전체)로 받은 줄이다. 지금까지의 수령은 모두 비어 있다.
ALTER TABLE logistics.shopfloor_receipt_line
    ADD COLUMN putaway_location_id bigint REFERENCES mdm.location (location_id);

COMMENT ON COLUMN logistics.shopfloor_receipt_line.putaway_location_id IS '수령하며 바로 둔 위치 — 비면 전표 도착 위치로 받았다.';
