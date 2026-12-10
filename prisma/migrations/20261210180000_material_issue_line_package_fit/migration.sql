-- 출고 요청 줄 수량을 품목 소포장 배수로 맞춘다. 맞춘 줄만 맞추기 전 필요 수량과 쓴 소포장 크기를 남겨
-- 화면이 「필요 250 EA → 요청 300 EA」를 보일 수 있게 한다. 맞추지 않은 줄(소포장 정보 없음·통째 출고·기존 줄)은 둘 다 비운다.
ALTER TABLE logistics.material_issue_request_line
    ADD COLUMN required_qty app.qty_t,
    ADD COLUMN package_qty  app.qty_t,
    ADD CONSTRAINT ck_material_issue_line_package_fit CHECK (
        (required_qty IS NULL) = (package_qty IS NULL) AND (package_qty IS NULL OR (package_qty > 0 AND required_qty > 0))
    );

COMMENT ON COLUMN logistics.material_issue_request_line.required_qty IS
    '소포장 배수로 맞추기 전 필요 수량(재고 단위). 맞추지 않은 줄은 NULL';
COMMENT ON COLUMN logistics.material_issue_request_line.package_qty IS
    '요청 수량을 맞출 때 쓴 소포장 크기 = 품목 LOT 기본 크기 ÷ LOT 당 패키징 수량(재고 단위). 맞추지 않은 줄은 NULL';
