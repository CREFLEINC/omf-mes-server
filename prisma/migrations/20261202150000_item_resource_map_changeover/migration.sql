-- 생산 전환 시간(사용자 2026-12-02) — 자동 분배의 교대별 최대 수량이 품목이 바뀌는 칸에서 퍼징을, 금형이 바뀌는 칸에서 금형 교체를 뺀다.
-- 품목 × 설비 × 금형 줄에 둔다 — 같은 품목이라도 설비·금형마다 시간이 다르다. NULL 칸만 더한다(forward-only).
ALTER TABLE mdm.item_resource_map
    ADD COLUMN mold_change_minutes integer,
    ADD COLUMN purge_minutes integer,
    ADD CONSTRAINT ck_item_resource_map_mold_change CHECK (mold_change_minutes IS NULL OR mold_change_minutes BETWEEN 0 AND 1440),
    ADD CONSTRAINT ck_item_resource_map_purge CHECK (purge_minutes IS NULL OR purge_minutes BETWEEN 0 AND 1440);
COMMENT ON COLUMN mdm.item_resource_map.mold_change_minutes IS '금형 교체 시간(분) — 이 금형을 이 설비에 거는 시간. NULL 은 미등록';
COMMENT ON COLUMN mdm.item_resource_map.purge_minutes IS '퍼징 시간(분) — 이 설비에서 이 품목으로 바꿀 때 수지를 빼내는 시간. 교대 시작마다가 아니라 품목이 바뀔 때만 뺀다. NULL 은 미등록';
