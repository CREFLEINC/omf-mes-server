-- 재고 직접 등록 — 검사 생략 기록 번호 · 반영 뒤 P/O 라인(자재) · ERP W/O(생산) 연결(omf-all-around#383).
-- ⭐ forward-only — 빈 칸 · CHECK 를 더하기만 한다. 기존 행은 모두 비어 있어 CHECK 를 그대로 통과한다.

ALTER TABLE inventory.stock_direct_registration
    -- 마지막 승인(결재 트랜잭션 안)은 채번할 수 없어(채번은 트랜잭션 밖 — I-2.md R-2) 등록 · 다시 상신 때 미리 받아 둔다.
    ADD COLUMN inspection_request_no  varchar(100),
    ADD COLUMN purchase_order_line_id bigint REFERENCES logistics.purchase_order_line(purchase_order_line_id),
    ADD COLUMN production_order_id    bigint REFERENCES planning.production_order(production_order_id),
    ADD COLUMN linked_at              timestamptz,
    ADD COLUMN linked_by              bigint REFERENCES app.app_user(app_user_id),
    -- P/O 라인은 자재만, ERP W/O 는 생산만 잇는다(반제품은 잇지 않는다). 둘을 같이 잇지 않는다.
    ADD CONSTRAINT ck_stock_direct_registration_link_type CHECK (
        (purchase_order_line_id IS NULL OR lot_type_code = 'MATERIAL')
        AND (production_order_id IS NULL OR lot_type_code = 'PRODUCTION')
        AND (purchase_order_line_id IS NULL OR production_order_id IS NULL)),
    -- 연결은 반영된 등록에만, 한 번에 연결 대상 · 시각이 같이 찬다.
    ADD CONSTRAINT ck_stock_direct_registration_linked CHECK (
        ((purchase_order_line_id IS NOT NULL OR production_order_id IS NOT NULL) = (linked_at IS NOT NULL))
        AND (linked_at IS NULL OR status_code = 'POSTED'));

COMMENT ON COLUMN inventory.stock_direct_registration.inspection_request_no IS
  '반영 때 만드는 검사 생략(SKIPPED · DEFAULT) 기록의 번호 — 결재 전에 미리 받아 둔다';
COMMENT ON COLUMN inventory.stock_direct_registration.purchase_order_line_id IS
  '자재 — 반영 뒤 [발주 연결]로 이은 ERP P/O 라인. 잇는 순간 받은 수량이 오르고 ERP 구매입고가 적재된다';
COMMENT ON COLUMN inventory.stock_direct_registration.production_order_id IS
  '생산 — 반영 뒤 [작업지시 연결]로 이은 ERP W/O. 잇는 순간 ERP 생산입고가 적재된다(MES W/O 진척은 바꾸지 않는다)';
