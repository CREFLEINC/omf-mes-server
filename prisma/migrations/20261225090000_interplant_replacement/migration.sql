-- 공장간 교환 · 재작업(사용자 결정 2026-12-25).
-- 다른 공장에서 다시 온 이동이 어느 공장간 반송의 교환품인지를 남긴다. 도착 확정이 자동으로 잇고 사람이 고친다.
-- 표 · 칸을 지우거나 바꾸지 않는다.

CREATE TABLE logistics.stock_transfer_replacement (
    stock_transfer_replacement_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    -- 다시 온 이동(교환품 · 재작업품).
    stock_transfer_id BIGINT NOT NULL REFERENCES logistics.stock_transfer (stock_transfer_id),
    -- 지난번 공장간 반송(INTERPLANT_RETURN). 품목은 이 반송의 품목이다(반송 한 건은 품목이 하나다).
    return_stock_transfer_id BIGINT NOT NULL REFERENCES logistics.stock_transfer (stock_transfer_id),
    replaced_qty NUMERIC(20, 6) NOT NULL,
    linked_automatically BOOLEAN NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    created_by BIGINT,
    CONSTRAINT uq_stock_transfer_replacement UNIQUE (stock_transfer_id, return_stock_transfer_id),
    CONSTRAINT ck_stock_transfer_replacement_qty CHECK (replaced_qty > 0),
    CONSTRAINT ck_stock_transfer_replacement_self CHECK (stock_transfer_id <> return_stock_transfer_id)
);
CREATE INDEX ix_stock_transfer_replacement_return ON logistics.stock_transfer_replacement (return_stock_transfer_id);
