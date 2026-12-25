-- 등록해 둔 출고(공급사 반품 · 기타출고)를 나중에 확정한 사람과 시각이다 — 창고 PDA 가 LOT 을 스캔해 확정하면 작업자가,
-- 관리웹이 확정하면 계정이 남는다(사용자 결정 2026-12-25). 등록과 함께 확정한 출고는 비어 있다(만든 사람 · 만든 시각이 곧 그것이다).
-- 하위 호환: 칸을 더하기만 한다 — 옛 코드는 이 칸을 모른 채 확정한다.
ALTER TABLE logistics.goods_issue
    ADD COLUMN posted_at timestamptz,
    ADD COLUMN posted_by bigint REFERENCES app.app_user(app_user_id),
    ADD COLUMN posted_worker_id bigint REFERENCES mdm.worker(worker_id);
COMMENT ON COLUMN logistics.goods_issue.posted_at IS '등록해 둔 출고를 확정한 시각 — 등록과 함께 확정한 출고는 비어 있다';
COMMENT ON COLUMN logistics.goods_issue.posted_by IS '관리웹에서 확정한 계정';
COMMENT ON COLUMN logistics.goods_issue.posted_worker_id IS 'PDA 에서 LOT 을 스캔해 확정한 작업자 — 계정(posted_by)이 없는 확정';
