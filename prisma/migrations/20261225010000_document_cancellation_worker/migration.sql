-- PDA 에서 결재 없이 취소한 물류 문서(자재 피킹 출고)는 계정이 아니라 작업자·단말이 취소한다(사용자 결정 2026-12-25).
-- 하위 호환: 옛 코드는 늘 cancelled_by 를 채운다 — NOT NULL 을 풀고 칸을 더하기만 한다.
ALTER TABLE app.document_cancellation
    ALTER COLUMN cancelled_by DROP NOT NULL,
    ADD COLUMN cancelled_worker_id   bigint REFERENCES mdm.worker(worker_id),
    ADD COLUMN cancelled_terminal_id bigint REFERENCES mdm.terminal(terminal_id),
    ADD CONSTRAINT ck_document_cancellation_actor CHECK (cancelled_by IS NOT NULL OR cancelled_worker_id IS NOT NULL);
COMMENT ON COLUMN app.document_cancellation.cancelled_worker_id IS 'PDA 에서 결재 없이 취소한 작업자 — 계정(cancelled_by)이 없는 취소';
COMMENT ON COLUMN app.document_cancellation.cancelled_terminal_id IS 'PDA 에서 결재 없이 취소한 단말';
