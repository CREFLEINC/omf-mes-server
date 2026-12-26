-- 생산창고가 담는 자재 유형(사용자 결정 2026-12-26). W/O 배포가 자재의 출발 생산 창고를 재고 · 보관 위치로 정할 수 없을 때 쓴다 —
-- 전에는 창고 코드순 첫 생산 창고로 정해 부자재가 원자재 생산 창고로 잡혔다. 비어 있으면 옛 뜻 그대로다.
-- 배포 중 옛 코드는 이 칸을 읽지도 쓰지도 않는다.
ALTER TABLE mdm.warehouse
    ADD COLUMN handled_item_type_codes varchar(50)[] NOT NULL DEFAULT '{}';

COMMENT ON COLUMN mdm.warehouse.handled_item_type_codes IS
    '생산창고가 담는 자재 유형(ITEM_TYPE). 생산창고만 둔다. 한 유형은 공장의 생산창고 하나에만 둔다(서버가 저장 때 본다)';
