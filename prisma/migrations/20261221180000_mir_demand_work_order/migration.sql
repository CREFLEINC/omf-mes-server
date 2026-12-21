-- 보충 요청을 일으킨 W/O(사용자 결정 2026-12-21 · PL13 추적 W/O 를 배포하면 자재창고에 요청). 그 W/O 로 소모되지 않는다 —
-- 소모(W/O 출고) 요청은 work_order_id 이고 마감 대조·취소 정리가 그 칸으로 W/O 출고를 찾는다. 보충 요청만 채운다.
-- null 허용 · 기본값 없음 — 블루-그린 배포 중 옛 코드가 봐도 그대로다.
ALTER TABLE logistics.material_issue_request
    ADD COLUMN demand_work_order_id bigint,
    ADD CONSTRAINT fk_material_issue_request_demand_work_order
        FOREIGN KEY (demand_work_order_id) REFERENCES production.work_order (work_order_id),
    ADD CONSTRAINT ck_mir_demand_replenishment
        CHECK (demand_work_order_id IS NULL OR request_type_code = 'REPLENISHMENT');

CREATE INDEX ix_material_issue_request_demand_work_order ON logistics.material_issue_request (demand_work_order_id);

COMMENT ON COLUMN logistics.material_issue_request.demand_work_order_id IS
    '보충 요청을 일으킨 W/O — 그 W/O 배포 때 자재창고에 낸 요청. W/O 를 취소하면 아직 집지 않은 요청을 취소한다. 소모는 work_order_id.';
