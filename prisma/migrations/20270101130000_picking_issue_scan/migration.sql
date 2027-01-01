-- PDA 여러 대가 한 요청을 나눠 출고할 때 다른 기기가 스캔한 것을 보여 준다(사용자 승인 2027-01-01). 표시만 하고 출고를 막지 않는다.
-- 지시서에 적으면 version_no 가 올라 다른 PDA 의 출고가 409 로 거절되므로 따로 둔다.
CREATE TABLE logistics.picking_issue_scan (
    picking_order_id bigint      NOT NULL REFERENCES logistics.picking_order (picking_order_id) ON DELETE CASCADE,
    terminal_id      bigint      NOT NULL REFERENCES mdm.terminal (terminal_id) ON DELETE CASCADE,
    worker_id        bigint      NOT NULL REFERENCES mdm.worker (worker_id) ON DELETE CASCADE,
    lots             jsonb       NOT NULL,
    picking_cart_ids jsonb       NOT NULL,
    updated_at       timestamptz NOT NULL,
    PRIMARY KEY (picking_order_id, terminal_id)
);

COMMENT ON TABLE logistics.picking_issue_scan IS '출고 화면에서 PDA 한 대가 스캔했고 아직 출고하지 않은 것. 마지막 저장 뒤 10분이 지나면 없는 것으로 본다';
COMMENT ON COLUMN logistics.picking_issue_scan.lots IS '소포장 [{pickingLineId, lotId}]. 보낸 그대로 두고, 이미 나갔거나 피킹에서 뺀 것은 읽을 때 거른다';
COMMENT ON COLUMN logistics.picking_issue_scan.picking_cart_ids IS '대차 id 배열. 대차에 실린 LOT 은 lots 에 넣지 않는다';
