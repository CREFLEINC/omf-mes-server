-- 라벨을 찍은 대차에 이어 실으면 그 라벨을 못 쓰게 하고 새 번호로 옮긴다(사용자 승인 2027-01-01).
ALTER TABLE logistics.picking_cart DROP CONSTRAINT ck_picking_cart_void_reason;
ALTER TABLE logistics.picking_cart ADD CONSTRAINT ck_picking_cart_void_reason CHECK (void_reason_code IN ('UNPICKED', 'REQUEST_CLOSED', 'RELOADED'));
COMMENT ON COLUMN logistics.picking_cart.void_reason_code IS '라벨을 못 쓰게 된 이유 — UNPICKED 라벨을 찍은 뒤 자재를 뺐다 · REQUEST_CLOSED 출고 요청이 닫혔다 · RELOADED 라벨을 찍은 뒤 이어 실어 새 번호로 옮겼다';
