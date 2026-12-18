-- 공장별 검사 기준·품목 조회에서 BOM 구성품을 품목으로 찾는 조건을 지원한다.
CREATE INDEX ix_bom_component_item ON planning.bom_component (component_item_id);
