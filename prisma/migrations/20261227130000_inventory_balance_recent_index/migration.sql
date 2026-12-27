-- 자재 재고 목록 — 창고 안의 품목과 마지막 입출고 시각을 품목마다 한 줄씩만 짚는다. 표와 값은 바꾸지 않는다.
-- 1년 치 시험 DB(잔액 378만 줄)에서 만드는 데 3~15초, 107MB(그동안 재고를 움직이는 요청은 기다린다).
CREATE INDEX ix_inventory_balance_recent ON inventory.inventory_balance (warehouse_id, item_id, last_transaction_at);
-- 새 색인의 앞부분과 같아 쓰임이 겹친다.
DROP INDEX inventory.ix_inventory_balance_warehouse;

-- 정상이 아닌 LOT 만 — 재고를 더할 때 LOT 판정을 보려고 LOT 표를 다 읽지 않는다. 1년 치 200만 LOT 가운데 1만 2천, 0.3MB.
-- 부분 색인이라 Prisma schema 에 적을 수 없어 여기에만 둔다. 쓰는 질의는 조건을 SQL 글자로 적어야 색인을 탄다.
CREATE INDEX ix_lot_not_normal ON trace.lot (lot_id) WHERE status_code <> 'NORMAL';
