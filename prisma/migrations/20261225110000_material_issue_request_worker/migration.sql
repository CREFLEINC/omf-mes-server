-- 생산 창고 PDA 가 낸 창고 보충 요청과 PDA 에서 한 요청 취소는 계정이 아니라 작업자가 한다(사용자 결정 2026-12-25).
-- 하위 호환: 칸을 더하기만 한다 — 옛 코드는 이 칸을 모른 채 계정 칸(requested_by · cancelled_by)만 채운다.
ALTER TABLE logistics.material_issue_request
    ADD COLUMN requested_worker_id bigint REFERENCES mdm.worker(worker_id),
    ADD COLUMN cancelled_worker_id bigint REFERENCES mdm.worker(worker_id);
COMMENT ON COLUMN logistics.material_issue_request.requested_worker_id IS 'PDA 에서 요청한 작업자 — 계정(requested_by)이 없는 요청';
COMMENT ON COLUMN logistics.material_issue_request.cancelled_worker_id IS 'PDA 에서 취소한 작업자 — 계정(cancelled_by)이 없는 취소';
