-- 공장별 ERP 받기 · 보내기 켜고 끄기(사용자 결정 2026-12-17). 줄이 없는 공장은 둘 다 켜짐이다.
CREATE TABLE integration.erp_plant_setting (
    plant_id        bigint PRIMARY KEY,
    receive_enabled boolean NOT NULL DEFAULT true,
    send_enabled    boolean NOT NULL DEFAULT true,
    updated_at      timestamptz(6) NOT NULL DEFAULT clock_timestamp(),
    updated_by      bigint,
    version_no      integer NOT NULL DEFAULT 1,
    CONSTRAINT fk_erp_plant_setting_plant FOREIGN KEY (plant_id) REFERENCES mdm.plant (plant_id)
);

-- 보낼 행을 만들어 봐야 어느 공장 건인지 안다 — 실행기가 멈추면서 적고, 그 공장이 꺼져 있는 동안 다시 잡지 않는다.
ALTER TABLE integration.integration_message
    ADD COLUMN held_plant_codes varchar(50)[] NOT NULL DEFAULT '{}';

COMMENT ON COLUMN integration.integration_message.held_plant_codes IS
    '보내기가 꺼져 이 메시지를 멈추게 한 공장 코드. 비어 있으면 공장 때문에 멈춘 것이 아니다';
