-- 자재 창고 ↔ 생산 창고 재고 이동을 받은 양만 ERP 하루 합산으로 보내는가(이동 중 재고 · 사용자 결정 2026-12-21).
-- 반출 때 공장이 이동 중 재고를 쓰면 참이고 그때는 재고이동 송신을 넣지 않는다. 하루 합산은 참인 이동의 도착만 묶는다 —
-- 송신 기능 전에 반출한 이동은 송신 메시지가 없어 메시지로는 가를 수 없다. 기본값이 있어 옛 코드도 그대로 쓴다.
ALTER TABLE logistics.stock_transfer ADD COLUMN erp_move_daily boolean NOT NULL DEFAULT false;
COMMENT ON COLUMN logistics.stock_transfer.erp_move_daily IS
    '받은 양만 ERP 하루 합산으로 보내는 자재 ↔ 생산 이동 — 반출 때 재고이동 송신을 넣지 않았다';
