-- 품목의 생산 창고(사용자 결정 2026-12-26) — W/O 자재를 어느 생산 창고에서 내보낼지 공장 · 품목마다 하나 정한다.
-- 재고 · 보관 위치 · 자재 유형보다 먼저 따른다. 행이 없으면 「미지정」이다. 같은 품목이 두 공장 BOM 에 들 수 있어 품목 칸으로 두지 않는다.
CREATE TABLE mdm.item_production_warehouse (
    plant_id     bigint NOT NULL REFERENCES mdm.plant (plant_id),
    item_id      bigint NOT NULL REFERENCES mdm.item (item_id),
    warehouse_id bigint NOT NULL REFERENCES mdm.warehouse (warehouse_id),
    created_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
    created_by   bigint,
    updated_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_by   bigint,
    PRIMARY KEY (plant_id, item_id)
);

CREATE INDEX ix_item_production_warehouse_item ON mdm.item_production_warehouse (item_id);
CREATE INDEX ix_item_production_warehouse_warehouse ON mdm.item_production_warehouse (warehouse_id);

CREATE TRIGGER trg_item_production_warehouse_set_updated_at
    BEFORE UPDATE ON mdm.item_production_warehouse
    FOR EACH ROW EXECUTE FUNCTION app.set_updated_at();

COMMENT ON TABLE mdm.item_production_warehouse IS '품목의 생산 창고 — 공장 · 품목마다 하나. W/O 자재 출고 요청이 재고보다 먼저 따른다.';
