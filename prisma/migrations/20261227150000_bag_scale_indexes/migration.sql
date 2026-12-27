-- 피킹할 때 봉지마다 LOT 이 생겨 LOT 과 라벨 기록이 하루 수천 줄씩 는다. 그 줄을 모두 훑던 조회가 탈 색인이다. 표와 값은 바꾸지 않는다.
-- 봉지 146만 개가 든 시험 DB 에서 하나 만드는 데 2.5초 안이다(그동안 그 표에 쓰는 요청은 기다린다).

-- 입하 LOT 의 첫 LOT — LOT 번호 순서가 색인에 없으면 DB 가 LOT 표를 처음부터 훑는다(통합 대시보드가 30초 제한에 걸렸다).
CREATE INDEX ix_lot_inbound_lot_first ON trace.lot (inbound_lot_id, lot_id);
DROP INDEX trace.ix_lot_inbound_lot;
ALTER INDEX trace.ix_lot_inbound_lot_first RENAME TO ix_lot_inbound_lot;

-- 떼어 낸 분할 LOT 의 원래 LOT.
CREATE INDEX ix_lot_parent ON trace.lot (parent_lot_id) WHERE parent_lot_id IS NOT NULL;

-- 라벨 발행 대기 — 분할 LOT 과 발행 기록을 LOT 순서로 나란히 읽어 기록이 없는 것만 남긴다.
CREATE INDEX ix_lot_split ON trace.lot (lot_id) INCLUDE (plant_id)
  WHERE source_type_code IN ('GOODS_ISSUE_SPLIT', 'PICKING_SPLIT') AND lifecycle_status_code IS DISTINCT FROM 'VOIDED';
CREATE INDEX ix_document_issue_material_label ON app.document_issue_log (target_id)
  WHERE target_type_code = 'LOT' AND document_type_code = 'MATERIAL_LOT_LABEL';
CREATE INDEX ix_document_issue_failed ON app.document_issue_log (target_id) WHERE print_outcome_code = 'FAILED';

-- 라벨 발행 「찍음」 — 그 기간에 나눈 LOT.
CREATE INDEX ix_lot_relation_split_occurred ON trace.lot_relation (occurred_at) INCLUDE (target_lot_id) WHERE relation_type_code = 'SPLIT';
