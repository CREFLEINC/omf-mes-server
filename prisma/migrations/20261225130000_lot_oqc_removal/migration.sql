-- 생산 창고 OQC 합격 판정에서 불량을 빼고 다른 합격 LOT 의 제품으로 채운다(사용자 결정 2026-12-25 · PL11).
-- 하위 호환: 표 둘과 코드값 하나를 더하기만 한다 — 쓰는 코드는 뒤 PR 이다.

-- ① 뺀 기록 — 판정 하나에 한 줄. 취소한 판정의 줄도 남는다(취소 여부는 판정 상태로 본다).
CREATE TABLE quality.lot_oqc_removal (
    lot_oqc_removal_id    bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    inspection_result_id  bigint      NOT NULL REFERENCES quality.inspection_result(inspection_result_id),
    lot_id                bigint      NOT NULL REFERENCES trace.lot(lot_id),
    location_id           bigint      NOT NULL REFERENCES mdm.location(location_id),
    defect_lot_id         bigint      NOT NULL REFERENCES trace.lot(lot_id),
    removed_qty           app.qty_t   NOT NULL,
    uom_id                bigint      NOT NULL REFERENCES mdm.uom(uom_id),
    created_at            timestamptz NOT NULL DEFAULT clock_timestamp(),
    created_by            bigint,
    CONSTRAINT uq_lot_oqc_removal_result UNIQUE (inspection_result_id),
    CONSTRAINT uq_lot_oqc_removal_defect_lot UNIQUE (defect_lot_id),
    CONSTRAINT ck_lot_oqc_removal_qty CHECK (removed_qty > 0),
    CONSTRAINT ck_lot_oqc_removal_lots CHECK (lot_id <> defect_lot_id)
);
CREATE INDEX ix_lot_oqc_removal_lot ON quality.lot_oqc_removal (lot_id);
COMMENT ON TABLE quality.lot_oqc_removal IS '생산 창고 OQC 합격 판정이 LOT 에서 뺀 불량 — 판정 하나에 한 줄';
COMMENT ON COLUMN quality.lot_oqc_removal.lot_id IS '판정한 LOT — 채운 제품이 들어간 LOT 이기도 하다';
COMMENT ON COLUMN quality.lot_oqc_removal.location_id IS '작업자가 고른 자리 — 여기서 빼고 여기에 채운다';
COMMENT ON COLUMN quality.lot_oqc_removal.defect_lot_id IS '뺀 수량으로 새로 만든 불량 LOT(원천 OQC_REMOVAL_SPLIT)';

-- ② 채운 기록 — 가져온 LOT · 자리마다 한 줄.
--    trace.lot_relation 에 두지 않는다: 두 LOT 이 서로 채워 주거나 나눈 LOT 이 원래 LOT 을 채우면 순환 방지 트리거가 막는다.
CREATE TABLE quality.lot_oqc_refill (
    lot_oqc_refill_id     bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    lot_oqc_removal_id    bigint      NOT NULL REFERENCES quality.lot_oqc_removal(lot_oqc_removal_id),
    source_lot_id         bigint      NOT NULL REFERENCES trace.lot(lot_id),
    source_location_id    bigint      NOT NULL REFERENCES mdm.location(location_id),
    refill_qty            app.qty_t   NOT NULL,
    created_at            timestamptz NOT NULL DEFAULT clock_timestamp(),
    created_by            bigint,
    CONSTRAINT uq_lot_oqc_refill_source UNIQUE (lot_oqc_removal_id, source_lot_id, source_location_id),
    CONSTRAINT ck_lot_oqc_refill_qty CHECK (refill_qty > 0)
);
CREATE INDEX ix_lot_oqc_refill_source_lot ON quality.lot_oqc_refill (source_lot_id);
COMMENT ON TABLE quality.lot_oqc_refill IS '불량을 뺀 자리를 채운 제품 — 가져온 LOT · 자리마다 한 줄. 단위는 lot_oqc_removal.uom_id 다';

-- ③ 불량 LOT 의 원천 — source_id 는 판정(inspection_result)이다. 배포는 migrate 만 돌아 seed 와 같은 값을 여기서도 넣는다.
INSERT INTO mdm.code_value (code_group_id, code, code_name, display_order, name_ko, name_vi)
SELECT cg.code_group_id, 'OQC_REMOVAL_SPLIT', 'OQC 불량 분리', 110, 'OQC 불량 분리', 'Tách hàng lỗi khi OQC'
  FROM mdm.code_group cg WHERE cg.group_code = 'LOT_SOURCE_TYPE'
ON CONFLICT (code_group_id, code) DO NOTHING;
