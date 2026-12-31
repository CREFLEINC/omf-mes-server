-- PDA 여러 대가 한 피킹 지시를 나눠 집을 때 다른 기기가 고른 구역을 보여 준다(사용자 승인 2026-12-31). 표시만 하고 피킹을 막지 않는다.
-- 지시서에 적으면 version_no 가 올라 다른 PDA 의 피킹이 409 로 거절되므로 따로 둔다.
CREATE TABLE logistics.picking_zone_selection (
    picking_order_id bigint        NOT NULL REFERENCES logistics.picking_order (picking_order_id) ON DELETE CASCADE,
    terminal_id      bigint        NOT NULL REFERENCES mdm.terminal (terminal_id) ON DELETE CASCADE,
    worker_id        bigint        NOT NULL REFERENCES mdm.worker (worker_id) ON DELETE CASCADE,
    zones            varchar(50)[] NOT NULL,
    updated_at       timestamptz   NOT NULL,
    PRIMARY KEY (picking_order_id, terminal_id)
);

COMMENT ON TABLE logistics.picking_zone_selection IS '피킹 지시에서 PDA 한 대가 지금 고른 구역. 마지막 저장 뒤 10분이 지나면 없는 것으로 본다';
COMMENT ON COLUMN logistics.picking_zone_selection.zones IS 'PDA 가 위치 이름에서 만든 구역 이름(K-45-1-01 → K-45). 서버는 뜻을 해석하지 않는다';
