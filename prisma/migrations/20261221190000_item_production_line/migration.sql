-- 품목-생산라인 연결(클라이언트 요청 item-production-line-link · 사용자 결정 2026-12-21). 품목을 어느 라인에서 만드는가 —
-- 조립 라인은 설비가 없어 설비 소속(equipment.production_line_id)으로는 라인을 못 정한다. 한 품목이 여러 라인에 이어질 수 있다.
CREATE TABLE mdm.item_production_line (
    item_production_line_id bigserial PRIMARY KEY,
    plant_id                bigint  NOT NULL REFERENCES mdm.plant (plant_id),
    item_id                 bigint  NOT NULL REFERENCES mdm.item (item_id),
    production_line_id      bigint  NOT NULL REFERENCES mdm.production_line (production_line_id),
    is_default              boolean NOT NULL DEFAULT false,
    priority_no             integer NOT NULL DEFAULT 100 CHECK (priority_no >= 0),
    is_active               boolean NOT NULL DEFAULT true,
    remarks                 text,
    created_at              timestamptz NOT NULL DEFAULT clock_timestamp(),
    created_by              bigint,
    updated_at              timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_by              bigint,
    version_no              integer NOT NULL DEFAULT 1 CHECK (version_no > 0),
    CONSTRAINT uq_item_production_line UNIQUE (plant_id, item_id, production_line_id)
);

-- 라인 자동 지정이 고를 «기본»은 공장·품목마다 하나다.
CREATE UNIQUE INDEX uq_item_production_line_default
    ON mdm.item_production_line (plant_id, item_id)
    WHERE is_default AND is_active;

CREATE INDEX ix_item_production_line_line ON mdm.item_production_line (production_line_id);
CREATE INDEX ix_item_production_line_item ON mdm.item_production_line (item_id);

CREATE TRIGGER trg_item_production_line_set_updated_at
    BEFORE UPDATE ON mdm.item_production_line
    FOR EACH ROW EXECUTE FUNCTION app.set_updated_at();

COMMENT ON TABLE mdm.item_production_line IS '품목-생산라인 연결 — 라인 자동 지정(계획 라인 → 품목 기본 라인 → 설비 라인)과 라인별 생산 품목.';
COMMENT ON COLUMN mdm.item_production_line.is_default IS '공장·품목마다 하나(uq_item_production_line_default · 사용 중인 것만).';
