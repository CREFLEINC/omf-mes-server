-- 「되돌려진 원장인가」를 찾을 때 탈 색인이다. 없으면 입고 취소 가능 판정이 원장 표를 끝까지 읽는다.
-- 표와 값은 바꾸지 않는다. 원장 63만 줄이 든 시험 DB 에서 만드는 데 0.05초다(그동안 원장 쓰기는 기다린다).
CREATE INDEX ix_inventory_transaction_reversal ON inventory.inventory_transaction (reversal_of_transaction_id) WHERE reversal_of_transaction_id IS NOT NULL;
