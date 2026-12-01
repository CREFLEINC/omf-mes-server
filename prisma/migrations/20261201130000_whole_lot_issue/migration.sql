-- 피처 021 생산 창고 LOT 통째 출고·출고 지시서 일괄 완료(omf-all-around#374) — 통째 표시·수량 제약 예외·추천 표시·완료 기록·PDA 권한.
-- ⭐ forward-only — 기본값 있는 칸을 더하고 CHECK 를 넓히기만 한다. 기존 행은 whole_lot=false 라 지금 규칙 그대로다(FR-002).

-- ① 통째 표시 — 만들 때 적고 바꾸지 않는다. 생산 창고 공장의 W/O 출고 요청만 참(보충·생산 창고 없는 공장은 거짓).
--    줄에도 두는 것은 수량 CHECK 를 줄 안에서 판정하려는 것이다(research R-1·R-2).
ALTER TABLE logistics.material_issue_request
    ADD COLUMN whole_lot boolean NOT NULL DEFAULT false;
ALTER TABLE logistics.material_issue_request_line
    ADD COLUMN whole_lot boolean NOT NULL DEFAULT false;
COMMENT ON COLUMN logistics.material_issue_request.whole_lot IS
  '피처 021 — 생산 창고 W/O 출고 지시서(LOT 통째·품목 단위 피킹·지시서 한 번 완료). 만들 때 적는다';
COMMENT ON COLUMN logistics.material_issue_request_line.whole_lot IS '헤더 whole_lot 과 같은 값 — 수량 CHECK 용';

-- ② 통째 줄만 요청보다 많이 출고할 수 있다(LOT 통째라 마지막 LOT 의 남는 양까지 나간다).
ALTER TABLE logistics.material_issue_request_line
    DROP CONSTRAINT ck_material_issue_line_qty,
    ADD CONSTRAINT ck_material_issue_line_qty CHECK (whole_lot OR issued_qty <= requested_qty);

-- ③ 추천 표시 — 배정이 만든 줄은 참, 통째 집기(:pick-lot)가 새로 넣은 줄은 거짓. ck_picking_qty 는 그대로다.
ALTER TABLE logistics.picking_line
    ADD COLUMN recommended boolean NOT NULL DEFAULT true;

-- ④ 완료 기록 — 통째 지시서를 :complete 로 닫을 때만. 단말 호출은 계정이 없어 단말·작업자가 주체다(020 선례).
ALTER TABLE logistics.picking_order
    ADD COLUMN completion_mode_code varchar(20),
    ADD COLUMN completed_at timestamptz,
    ADD COLUMN completed_by bigint REFERENCES app.app_user(app_user_id),
    ADD COLUMN completed_terminal_id bigint REFERENCES mdm.terminal(terminal_id),
    ADD COLUMN completed_worker_id bigint REFERENCES mdm.worker(worker_id),
    ADD CONSTRAINT ck_picking_order_completion_mode
        CHECK (completion_mode_code IS NULL OR completion_mode_code IN ('PICKED', 'UNPICKED')),
    ADD CONSTRAINT ck_picking_order_completion_actor
        CHECK (completion_mode_code IS NULL OR (completed_at IS NOT NULL
            AND (completed_by IS NOT NULL OR (completed_terminal_id IS NOT NULL AND completed_worker_id IS NOT NULL))));
COMMENT ON COLUMN logistics.picking_order.completion_mode_code IS
  '통째 지시서 출고 완료 방식 — PICKED(집은 LOT 만) · UNPICKED(피킹 없이 추천 LOT, 작업자 확인)';

-- ⑤ 화면 권한 — PDA 생산창고 출고(M-01-16)는 자재 출고·피킹(M-01-08)을 가진 역할에 준다(019 M-01-15 선례).
INSERT INTO app.role_permission (role_id, permission_code)
SELECT rp.role_id, 'M-01-16'
  FROM app.role_permission rp
 WHERE rp.permission_code = 'M-01-08'
ON CONFLICT (role_id, permission_code) DO NOTHING;
