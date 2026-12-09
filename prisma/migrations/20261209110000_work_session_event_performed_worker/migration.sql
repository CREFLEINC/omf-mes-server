-- 세션 사건(시작·중단·재개·종료)을 한 POP 작업자 — POP 작업 이력의 「작업 기록」이 사건마다 사람을 보인다(사용자 결정 2026-12-09).
-- performed_by 는 관리웹 계정이라 POP 사건에서는 비어 있다. 칸을 더하기만 해 옛 코드와 함께 산다.
-- 기존 행은 NULL 로 남긴다 — 그때 누가 했는지는 어디에도 남지 않아 되채울 수 없다.
ALTER TABLE production.work_session_event
    ADD COLUMN performed_worker_id bigint REFERENCES mdm.worker(worker_id);
COMMENT ON COLUMN production.work_session_event.performed_worker_id IS
    '사건을 한 POP 작업자(X-Worker-No). 관리웹 사건(강제 종료)과 2026-12-09 전 기록은 NULL';
