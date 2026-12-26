-- 성능 개선 1단계 색인 — 14개를 더하고, 같은 앞부분의 고유 색인이 이미 있는 5개를 지운다. 표와 값은 바꾸지 않는다.
-- 1년 치 시험 DB 에서 재었다: 모두 합쳐 237MB, 하나 만드는 데 가장 길게 2.3초(그동안 그 표에 쓰는 요청은 기다린다).
--
-- 부분 색인 셋은 Prisma schema 에 적을 수 없어 여기에만 둔다. 쓰는 질의는 조건을 바인드 변수가 아니라 SQL 글자로 적어야 색인을 탄다.

-- LOT 번호 매기기(LIKE '앞부분%')와 공장 없이 번호로 찾기. uq_lot 은 plant_id 가 앞이고 기본 정렬 규칙이라 둘 다 못 탄다.
CREATE INDEX ix_lot_no ON trace.lot (lot_no varchar_pattern_ops);
-- PDA 적치 대기 — 입하 LOT 표가 생기기 전 흐름의 LOT. 새 흐름 LOT 은 입하 LOT(ix_inbound_lot_status)에서 찾는다.
CREATE INDEX ix_lot_legacy_inbound ON trace.lot (plant_id)
  WHERE inbound_lot_id IS NULL AND source_type_code IN ('INBOUND_RECEIPT_LINE', 'LOT_SPLIT');
-- 검사 이력 — 판정이 바꾼 LOT 상태를 근거 문서로 찾는다.
CREATE INDEX ix_lot_status_event_source ON trace.lot_status_event (source_document_type_code, source_document_id)
  WHERE source_document_id IS NOT NULL;

-- 수량이 있는 잔액 줄만 — 다 쓴 LOT 의 0 줄이 1년 치의 96.6% 다. 넷 중 하나라도 0 이 아니면 남겨 어떤 합계도 달라지지 않는다.
CREATE INDEX ix_inventory_balance_stocked ON inventory.inventory_balance (plant_id, item_id)
  WHERE on_hand_qty <> 0 OR reserved_qty <> 0 OR picked_qty <> 0 OR blocked_qty <> 0;
-- 창고 간 수불 — 영업일 범위로 거른다.
CREATE INDEX ix_inventory_line_business_date ON inventory.inventory_transaction_line (business_date);

-- 설비 상세 · 대시보드 설비.
CREATE INDEX ix_production_result_equipment ON production.production_result (equipment_id, occurred_at);
-- 작업 세션으로 찾기 — 작업 시작 취소가 세션을 지울 때 외래키 확인이 네 표를 통째로 읽었다.
CREATE INDEX ix_production_result_session ON production.production_result (work_session_id);
CREATE INDEX ix_material_consumption_session ON production.material_consumption (work_session_id);
CREATE INDEX ix_work_session_event_session ON production.work_session_event (work_session_id);
CREATE INDEX ix_work_session_worker_session ON production.work_session_worker (work_session_id);

-- 근거 문서로 찾기 — 문서 진행 · 출고 요청 · 마감 조정.
CREATE INDEX ix_goods_receipt_source ON logistics.goods_receipt (source_document_type_code, source_document_id);
CREATE INDEX ix_picking_order_source ON logistics.picking_order (source_document_type_code, source_document_id);
CREATE INDEX ix_shipment_request ON logistics.shipment (shipment_request_id);
CREATE INDEX ix_inspection_request_work_order ON quality.inspection_request (work_order_id);

-- 고유 색인(uq_goods_issue_spare_line · uq_inventory_adjustment_line · uq_maintenance_order_item_seq ·
-- uq_work_order_resource_plan · uq_worker_qualification)의 앞부분과 같아 쓰임이 겹친다.
DROP INDEX logistics.ix_goods_issue_spare_line_issue;
DROP INDEX inventory.ix_inventory_adjustment_line_header;
DROP INDEX maintenance.ix_maintenance_order_item_order;
DROP INDEX production.ix_work_order_resource_assignment;
DROP INDEX mdm.ix_worker_qualification_worker;
