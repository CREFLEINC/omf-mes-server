-- 출하 피킹 빼기(omf-all-around#403) — PDA 에서 잘못 집은 LOT 을 뺀다. 예약을 풀어 가용으로 돌리고 LOT 품질 상태는 그대로 둔다.
-- 뺀 행은 지우지 않고 UNPICKED 로 남긴다(누가·언제·사유). 같은 LOT 을 같은 라인에 다시 집으면 새 행이 선다.

ALTER TABLE logistics.shipment_request_lot
    ADD COLUMN unpicked_at        timestamptz,
    ADD COLUMN unpicked_worker_id bigint REFERENCES mdm.worker(worker_id),
    ADD COLUMN unpick_reason_code varchar(30),
    ADD COLUMN unpick_reason_text varchar(200);
COMMENT ON COLUMN logistics.shipment_request_lot.unpicked_at IS '피킹 빼기 시각(UNPICKED 만)';
COMMENT ON COLUMN logistics.shipment_request_lot.unpicked_worker_id IS '피킹 빼기 작업자(PDA)';
COMMENT ON COLUMN logistics.shipment_request_lot.unpick_reason_code IS
  '피킹 빼기 사유 — WRONG_SCAN 잘못 스캔 · FIFO_VIOLATION 선입선출 어김 · CUSTOMER_LOT_MISMATCH 고객 지정 LOT 아님 · OTHER 기타(글 필수)';
COMMENT ON COLUMN logistics.shipment_request_lot.unpick_reason_text IS '피킹 빼기 사유 글(기타일 때 필수, ≤200자)';

ALTER TABLE logistics.shipment_request_lot DROP CONSTRAINT shipment_request_lot_status_code_check;
ALTER TABLE logistics.shipment_request_lot
    ADD CONSTRAINT shipment_request_lot_status_code_check CHECK (status_code IN ('PICKED', 'REPLACED', 'SHIPPED', 'UNPICKED')),
    ADD CONSTRAINT ck_shipment_request_lot_unpicked CHECK (
        (status_code = 'UNPICKED') = (unpicked_at IS NOT NULL AND unpick_reason_code IS NOT NULL)
    ),
    ADD CONSTRAINT ck_shipment_request_lot_unpick_reason CHECK (
        unpick_reason_code IS NULL
        OR (unpick_reason_code IN ('WRONG_SCAN', 'FIFO_VIOLATION', 'CUSTOMER_LOT_MISMATCH')
        OR (unpick_reason_code = 'OTHER' AND unpick_reason_text IS NOT NULL))
    );

-- 살아 있는 행(피킹·출하)만 하나 — 교체·뺀 행은 이력이라 같은 LOT 을 다시 집을 수 있다.
DROP INDEX logistics.uq_shipment_request_lot_live;
CREATE UNIQUE INDEX uq_shipment_request_lot_live
    ON logistics.shipment_request_lot (shipment_request_line_id, lot_id)
 WHERE status_code IN ('PICKED', 'SHIPPED');

COMMENT ON TABLE logistics.shipment_request_lot IS
  '출하 지시서 피킹 LOT(PDA LOT 통째 피킹) — 상태 PICKED·REPLACED·SHIPPED·UNPICKED, 출하 관리 코드, 교체·빼기 이력. 수량 정본은 예약(omf-all-around#305·#403)';

-- 코드값. ⭐ seed.ts 에도 같은 값이 있다.
INSERT INTO mdm.code_value (code_group_id, code, code_name, display_order, name_ko, name_vi)
SELECT cg.code_group_id, 'UNPICKED', '피킹 뺌', 40, '피킹 뺌', 'Đã bỏ lấy hàng'
  FROM mdm.code_group cg
 WHERE cg.group_code = 'SHIPMENT_REQUEST_LOT_STATUS'
ON CONFLICT (code_group_id, code) DO NOTHING;
