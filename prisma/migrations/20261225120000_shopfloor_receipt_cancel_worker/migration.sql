-- 생산 창고 PDA 에서 한 수령 취소는 계정이 아니라 작업자가 한다(사용자 결정 2026-12-25).
-- 하위 호환: 칸을 더하기만 한다 — 옛 코드는 이 칸을 모른 채 계정 칸(cancelled_by)만 채운다.
ALTER TABLE logistics.shopfloor_receipt
    ADD COLUMN cancelled_worker_id bigint REFERENCES mdm.worker(worker_id);
COMMENT ON COLUMN logistics.shopfloor_receipt.cancelled_worker_id IS 'PDA 에서 취소한 작업자 — 계정(cancelled_by)이 없는 취소';
