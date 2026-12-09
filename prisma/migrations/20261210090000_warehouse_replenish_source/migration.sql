-- 생산창고의 「채워 주는 자재 창고」(사용자 결정 2026-12-09). W/O 출고 요청의 출발 생산 창고를 고를 때 —
-- 생산 창고에 재고가 없으면 그 자재가 있는 자재 창고의 짝 생산 창고에서 나간다. 생산창고마다 하나, 자재 창고도 한 생산창고에만(1:1).
-- 비어 있으면 옛 뜻 그대로다. 배포 중 옛 코드는 이 칸을 읽지도 쓰지도 않는다.
ALTER TABLE mdm.warehouse
    ADD COLUMN replenish_source_warehouse_id bigint,
    ADD CONSTRAINT fk_warehouse_replenish_source FOREIGN KEY (replenish_source_warehouse_id) REFERENCES mdm.warehouse (warehouse_id),
    ADD CONSTRAINT ck_warehouse_replenish_source_not_self CHECK (replenish_source_warehouse_id <> warehouse_id),
    ADD CONSTRAINT uq_warehouse_replenish_source UNIQUE (replenish_source_warehouse_id);

COMMENT ON COLUMN mdm.warehouse.replenish_source_warehouse_id IS
    '생산창고를 채워 주는 자재 창고(1:1). 생산창고만 둔다. 출고 요청의 출발 생산 창고를 자재 창고에서 거꾸로 찾을 때 쓴다';
