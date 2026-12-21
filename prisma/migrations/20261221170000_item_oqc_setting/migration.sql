-- 공장별 품목 OQC 자동 의뢰 지정(사용자 결정 2026-12-21). 켠 (공장, 품목)의 생산 LOT 은 LOT 완료 때 OQC 의뢰가 선다. 행이 없으면 꺼짐이다.
CREATE TABLE quality.item_oqc_setting (
    plant_id   bigint NOT NULL,
    item_id    bigint NOT NULL,
    enabled    boolean NOT NULL DEFAULT true,
    updated_at timestamptz(6) NOT NULL DEFAULT clock_timestamp(),
    updated_by bigint,
    version_no integer NOT NULL DEFAULT 1,
    CONSTRAINT pk_item_oqc_setting PRIMARY KEY (plant_id, item_id),
    CONSTRAINT fk_item_oqc_setting_plant FOREIGN KEY (plant_id) REFERENCES mdm.plant (plant_id),
    CONSTRAINT fk_item_oqc_setting_item FOREIGN KEY (item_id) REFERENCES mdm.item (item_id)
);
