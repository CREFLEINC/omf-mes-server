-- 창고 보충 요청 줄이 어느 W/O 때문에 생겼나(사용자 결정 2026-12-25). 표만 더한다 — 옛 코드는 이 표를 모른다.
-- W/O 출고 요청(work_order_id)과 추적 W/O 배포 요청(demand_work_order_id)은 머리에 이미 있어 여기 적지 않는다.
CREATE TABLE logistics.material_issue_request_line_demand (
    material_issue_request_line_id bigint NOT NULL
        CONSTRAINT material_issue_request_line_demand_material_issue_request__fkey
        REFERENCES logistics.material_issue_request_line(material_issue_request_line_id) ON DELETE CASCADE,
    work_order_id                  bigint NOT NULL REFERENCES production.work_order(work_order_id),
    PRIMARY KEY (material_issue_request_line_id, work_order_id)
);
CREATE INDEX ix_material_issue_request_line_demand_work_order ON logistics.material_issue_request_line_demand (work_order_id);
COMMENT ON TABLE logistics.material_issue_request_line_demand IS
    '창고 보충 요청 줄을 만들 때 그 자재가 모자랐던(또는 자재 준비 화면에서 고른) W/O. 참고용 — 자재를 그 W/O 몫으로 잡지 않는다';
