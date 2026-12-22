-- 묶음 출고 표시(사용자 결정 2026-12-23). 박스 LOT 여러 개를 대차 한 대에 모아 보낸 출고 — 받는 쪽이 품목마다 묶음 라벨 한 장으로 확인한다.
-- 기본값이 있어 배포 중 옛 코드가 그대로 쓴다.
ALTER TABLE logistics.goods_issue
    ADD COLUMN bundled boolean NOT NULL DEFAULT false;
COMMENT ON COLUMN logistics.goods_issue.bundled IS
    '묶음으로 보낸 피킹 출고. 라벨만 묶는다 — 재고·LOT·출고 라인은 박스 LOT 그대로다';
