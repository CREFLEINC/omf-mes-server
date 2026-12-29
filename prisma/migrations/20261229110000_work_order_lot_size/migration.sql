-- 생산 LOT 을 실적 저장 때 하나씩 만들려면 배포할 때 정한 LOT 크기가 W/O 에 남아 있어야 한다(사용자 결정 2026-12-29).
ALTER TABLE production.work_order
    ADD COLUMN lot_size app.qty_t,
    ADD CONSTRAINT ck_work_order_lot_size CHECK (lot_size IS NULL OR lot_size > 0);

COMMENT ON COLUMN production.work_order.lot_size IS
    'LOT 하나에 담는 수량(W/O 단위). 배포할 때 정하고 POP 이 포장 기준에 맞춰 바꾼다. 배포 전이거나 원래 LOT 을 그대로 쓰는 재작업 W/O · 이 칸이 생기기 전에 마감된 W/O 는 NULL';

-- 이미 배포한 W/O — 마지막 LOT 만 나머지 수량이라 가장 큰 LOT 이 배포할 때 정한 크기다. 마감된 W/O 는 고칠 수 없고(block_closed_work_order_update) LOT 도 더 생기지 않아 비워 둔다.
UPDATE production.work_order w
   SET lot_size = l.lot_size
  FROM (SELECT source_id, max(initial_qty) AS lot_size
          FROM trace.lot
         WHERE source_type_code = 'WORK_ORDER' AND work_order_lot_seq IS NOT NULL
         GROUP BY source_id) l
 WHERE w.work_order_id = l.source_id AND w.closed_at IS NULL;
