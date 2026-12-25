-- 공급사 교환 · 공급처 재작업(사용자 결정 2026-12-25).
-- 반품 처분에 「반품만 · 교환 · 공급처 재작업」 구분을 적고, 반품 출고가 줄인 P/O 자리와
-- 다시 들어온 입하 LOT 이 어느 반품의 교환품인지를 남긴다. 표 · 칸을 지우거나 바꾸지 않는다.

ALTER TABLE quality.disposition_decision ADD COLUMN return_plan_code VARCHAR(50);
ALTER TABLE quality.disposition_decision ADD CONSTRAINT ck_disposition_decision_return_plan CHECK (
    return_plan_code IS NULL
    OR (disposition_type_code = 'RETURN' AND return_plan_code IN ('RETURN_ONLY', 'EXCHANGE', 'SUPPLIER_REWORK')));
COMMENT ON COLUMN quality.disposition_decision.return_plan_code IS 'RETURN_PLAN 코드값 — 반품 처분만. NULL = 구분 안 함.';

-- 반품 출고가 줄인 P/O 자리 — 그 출고를 취소하면 이 행대로 되돌리고 지운다.
CREATE TABLE logistics.supplier_return_po_release (
    supplier_return_po_release_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    goods_issue_id BIGINT NOT NULL REFERENCES logistics.goods_issue (goods_issue_id),
    inbound_receipt_line_id BIGINT NOT NULL REFERENCES logistics.inbound_receipt_line (inbound_receipt_line_id),
    purchase_order_line_id BIGINT NOT NULL REFERENCES logistics.purchase_order_line (purchase_order_line_id),
    released_qty NUMERIC(20, 6) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    created_by BIGINT,
    CONSTRAINT ck_supplier_return_po_release_qty CHECK (released_qty > 0)
);
CREATE INDEX ix_supplier_return_po_release_issue ON logistics.supplier_return_po_release (goods_issue_id);
CREATE INDEX ix_supplier_return_po_release_line ON logistics.supplier_return_po_release (inbound_receipt_line_id);
CREATE INDEX ix_supplier_return_po_release_po_line ON logistics.supplier_return_po_release (purchase_order_line_id);

-- 새 입하 LOT 이 어느 공급사 반품 출고의 교환품인가 — 입하 마감이 자동으로 잇고, 입고 마감 화면에서 고친다.
CREATE TABLE logistics.inbound_lot_replacement (
    inbound_lot_replacement_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    inbound_lot_id BIGINT NOT NULL REFERENCES trace.inbound_lot (inbound_lot_id),
    goods_issue_id BIGINT NOT NULL REFERENCES logistics.goods_issue (goods_issue_id),
    replaced_qty NUMERIC(20, 6) NOT NULL,
    linked_automatically BOOLEAN NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    created_by BIGINT,
    CONSTRAINT uq_inbound_lot_replacement UNIQUE (inbound_lot_id, goods_issue_id),
    CONSTRAINT ck_inbound_lot_replacement_qty CHECK (replaced_qty > 0)
);
CREATE INDEX ix_inbound_lot_replacement_issue ON logistics.inbound_lot_replacement (goods_issue_id);

INSERT INTO mdm.code_group (group_code, group_name, is_system_owned)
VALUES ('RETURN_PLAN', '반품 구분', true)
ON CONFLICT (group_code) DO NOTHING;

INSERT INTO mdm.code_value (code_group_id, code, code_name, display_order, name_ko, name_vi)
SELECT cg.code_group_id, v.code, v.code_name, v.display_order, v.code_name, v.name_vi
  FROM mdm.code_group cg
  JOIN (VALUES
    ('RETURN_PLAN', 'RETURN_ONLY', '반품만', 10, 'Chỉ trả hàng'),
    ('RETURN_PLAN', 'EXCHANGE', '교환', 20, 'Đổi hàng'),
    ('RETURN_PLAN', 'SUPPLIER_REWORK', '공급처 재작업', 30, 'Nhà cung cấp sửa lại'),
    ('INBOUND_LOT_EVENT_TYPE', 'RETURN_RELEASED', '반품으로 P/O 배정 줄임', 110, 'Giảm phân bổ P/O do trả hàng'),
    ('INBOUND_LOT_EVENT_TYPE', 'RETURN_RESTORED', '반품 취소로 P/O 배정 되돌림', 120, 'Khôi phục phân bổ P/O do hủy trả hàng'),
    ('INBOUND_LOT_EVENT_TYPE', 'REPLACEMENT_EDITED', '교환품 표시 수정', 130, 'Sửa đánh dấu hàng đổi')
  ) AS v (group_code, code, code_name, display_order, name_vi) ON v.group_code = cg.group_code
ON CONFLICT (code_group_id, code) DO NOTHING;
