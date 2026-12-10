-- W/O 자재 이관 예정(C안 · 사용자 결정 2026-12-10) — 생산 창고 통째 W/O 출고 요청을 배포할 때, 같은 라인에서 계획 시작이 바로 앞인
-- W/O 가 그 품목으로 남길 양을 이 W/O 몫으로 미리 잡는다. 받는 W/O 는 그만큼 창고에서 덜 집고, 자동 보충도 그만큼 덜 채운다.
-- 실제 이관(소모 조정 TRANSFER)은 「LOT 하나를 넘겼다」는 사실이라 여기 섞지 않는다 — 예정 때는 어느 LOT 이 넘어갈지 모른다.
-- 예정 몫 = 예정 − 같은 두 W/O · 품목의 실제 이관(0 아래는 0). 확정(SETTLED)되면 그 뒤로는 실제 이관만 센다.
-- 새 표만 더한다 — 배포 중 옛 코드는 이 표를 보지 않는다.
CREATE TABLE production.work_order_transfer_plan (
    work_order_transfer_plan_id bigserial      PRIMARY KEY,
    from_work_order_id          bigint         NOT NULL REFERENCES production.work_order(work_order_id),
    to_work_order_id            bigint         NOT NULL REFERENCES production.work_order(work_order_id),
    item_id                     bigint         NOT NULL REFERENCES mdm.item(item_id),
    uom_id                      bigint         NOT NULL REFERENCES mdm.uom(uom_id),
    planned_qty                 numeric(20, 6) NOT NULL,
    material_issue_request_id   bigint         NOT NULL REFERENCES logistics.material_issue_request(material_issue_request_id),
    status_code                 varchar(30)    NOT NULL DEFAULT 'PLANNED',
    settled_at                  timestamptz,
    settle_reason_code          varchar(30),
    settled_by                  bigint,
    settled_worker_id           bigint         REFERENCES mdm.worker(worker_id),
    created_at                  timestamptz    NOT NULL DEFAULT clock_timestamp(),
    created_by                  bigint,
    CONSTRAINT ck_wo_transfer_plan_qty CHECK (planned_qty > 0),
    CONSTRAINT ck_wo_transfer_plan_pair CHECK (from_work_order_id <> to_work_order_id),
    CONSTRAINT ck_wo_transfer_plan_status CHECK (status_code IN ('PLANNED', 'SETTLED')),
    CONSTRAINT ck_wo_transfer_plan_settled CHECK (
        (status_code = 'PLANNED' AND settled_at IS NULL AND settle_reason_code IS NULL)
        OR (status_code = 'SETTLED' AND settled_at IS NOT NULL AND settle_reason_code IN
            ('STEP_DONE', 'RECEIVER_STARTED', 'SENDER_CANCELLED', 'SENDER_FINALIZED', 'RECEIVER_CLOSED'))
    )
);

-- 바로 앞 W/O 하나만 잇는다 — 한 품목에 들어오는 예정과 나가는 예정은 살아 있는 것이 하나씩이다.
CREATE UNIQUE INDEX uq_wo_transfer_plan_live_to ON production.work_order_transfer_plan (to_work_order_id, item_id)
    WHERE status_code = 'PLANNED';
CREATE UNIQUE INDEX uq_wo_transfer_plan_live_from ON production.work_order_transfer_plan (from_work_order_id, item_id)
    WHERE status_code = 'PLANNED';

COMMENT ON TABLE production.work_order_transfer_plan IS
    'W/O 자재 이관 예정 — 같은 라인 바로 앞 W/O 가 남길 양을 받는 W/O 몫으로 잡는다(출고 요청 배포 때).';
COMMENT ON COLUMN production.work_order_transfer_plan.planned_qty IS '앞 W/O 가 남길 양 전부(봉지는 통째로 넘어간다) — 받는 요청 줄 단위(재고 단위)';
COMMENT ON COLUMN production.work_order_transfer_plan.material_issue_request_id IS '예정을 만든 받는 W/O 의 출고 요청';
COMMENT ON COLUMN production.work_order_transfer_plan.settle_reason_code IS
    'STEP_DONE 남은 자재 단계 마침 | RECEIVER_STARTED 받는 W/O 작업 시작 | SENDER_CANCELLED | SENDER_FINALIZED | RECEIVER_CLOSED';
COMMENT ON COLUMN production.work_order_transfer_plan.settled_by IS '확정한 계정(app_user) — 시스템·단말이면 NULL';
COMMENT ON COLUMN production.work_order_transfer_plan.settled_worker_id IS '확정한 POP 작업자';
COMMENT ON COLUMN production.work_order_transfer_plan.created_by IS '배포한 계정(app_user) — 0시 러너면 NULL';
