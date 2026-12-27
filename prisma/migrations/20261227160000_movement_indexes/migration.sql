-- 창고 간 수불은 기간으로 원장 줄을 골라 그 줄의 출고를 찾는다. 색인이 없으면 원장을 처음부터 끝까지 읽어 자료가 쌓일수록 느려진다. 표와 값은 바꾸지 않는다.
-- 원장 968만 줄의 시험 DB 에서 만드는 데 10초쯤 걸린다(그동안 원장에 쓰는 요청은 기다린다).
CREATE INDEX ix_inventory_line_between_warehouses ON inventory.inventory_transaction_line (business_date)
  INCLUDE (inventory_transaction_line_id, from_warehouse_id, to_warehouse_id) WHERE from_warehouse_id <> to_warehouse_id;
CREATE INDEX ix_goods_issue_line_transaction_line ON logistics.goods_issue_line (inventory_transaction_line_id);
