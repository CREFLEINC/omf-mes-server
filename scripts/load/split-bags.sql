-- 자재창고 봉지 분할을 흉내 낸다(성능 계획 4-1). ⛔ 부하 DB(load-db.sh) 전용 · clone-days.mjs 뒤에 한 번.
--
--   docker exec -i omf-mes-load-postgres-1 psql -v ON_ERROR_STOP=1 -U omf -d omf_mes < scripts/load/split-bags.sql
--
-- 현장은 입하 LOT 하나를 피킹할 때 소포장마다 새 LOT 으로 나눈다. 견본 하루는 LOT 을 통째로 내므로 이 LOT 들이 없다.
-- 자재창고에 남은 입하 LOT 마다 봉지 20개를 만들고 생산창고로 옮긴다. 14일이 지난 봉지는 다 쓴 것으로 본다(잔고 0).
-- 서버가 쓰는 모양 그대로다 — LOT(PICKING_SPLIT) · 계보(SPLIT) · 원장(분할 · 출고 · 투입) · 잔고.
\set bags 20
\timing on
SET session_replication_role = replica;
SET work_mem = '256MB';
SET maintenance_work_mem = '1GB';
-- 컨테이너 공유 메모리가 64MB 뿐이면 병렬 VACUUM 이 멈춘다.
SET max_parallel_maintenance_workers = 0;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM trace.lot WHERE source_type_code = 'PICKING_SPLIT') THEN RAISE EXCEPTION '이미 나눴다'; END IF;
END $$;

CREATE TEMP TABLE parents AS
SELECT l.lot_id, l.lot_no, l.item_id, l.plant_id, l.uom_id, l.inbound_lot_id, l.created_at + interval '1 hour' AS at,
       (l.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date AS day, b.inventory_balance_id AS balance_id, b.warehouse_id, b.location_id,
       b.on_hand_qty / :bags AS bag_qty, p.warehouse_id AS to_warehouse_id, p.location_id AS to_location_id,
       (SELECT array_agg(picking_line_id) FROM logistics.picking_line) [1 + (row_number() OVER (ORDER BY l.lot_id) % (SELECT count(*) FROM logistics.picking_line))::int] AS picking_line_id,
       nextval(pg_get_serial_sequence('inventory.inventory_transaction', 'inventory_transaction_id')) AS split_tx,
       nextval(pg_get_serial_sequence('inventory.inventory_transaction', 'inventory_transaction_id')) AS issue_tx,
       nextval(pg_get_serial_sequence('inventory.inventory_transaction', 'inventory_transaction_id')) AS use_tx
  FROM trace.lot l
  JOIN inventory.inventory_balance b ON b.lot_id = l.lot_id AND b.on_hand_qty > 0
  JOIN mdm.warehouse w ON w.warehouse_id = b.warehouse_id AND w.warehouse_type_code = 'MATERIAL'
  CROSS JOIN LATERAL (SELECT loc.warehouse_id, loc.location_id FROM mdm.location loc JOIN mdm.warehouse pw USING (warehouse_id)
                       WHERE pw.plant_id = l.plant_id AND pw.warehouse_code = 'WH21' ORDER BY loc.location_id LIMIT 1) p
 WHERE l.source_type_code = 'INBOUND_RECEIPT_LINE' AND l.created_at < now() - interval '1 day';

CREATE TEMP TABLE bags AS
SELECT p.*, n, nextval(pg_get_serial_sequence('trace.lot', 'lot_id')) AS bag_id, p.day < current_date - 14 AS used
  FROM parents p CROSS JOIN generate_series(1, :bags) n;

INSERT INTO trace.lot (lot_id, lot_no, item_id, lot_type_code, plant_id, initial_qty, uom_id, source_type_code, source_id, status_code, parent_lot_id,
                       inbound_lot_id, lifecycle_status_code, package_uom_id, package_count, qty_per_package, created_at, updated_at) OVERRIDING SYSTEM VALUE
SELECT bag_id, lot_no || '-S' || n, item_id, 'MATERIAL', plant_id, bag_qty, uom_id, 'PICKING_SPLIT', picking_line_id, 'NORMAL', lot_id,
       inbound_lot_id, 'ACTIVE', uom_id, 1, bag_qty, at, at FROM bags;

INSERT INTO trace.lot_relation (source_lot_id, target_lot_id, relation_type_code, relation_qty, uom_id, source_event_type_code, source_event_id,
                                allocation_method_code, trace_accuracy_code, occurred_at, created_at)
SELECT lot_id, bag_id, 'SPLIT', bag_qty, uom_id, 'PICKING_LINE', picking_line_id, 'EXACT', 'EXACT', at, at FROM bags;

INSERT INTO inventory.inventory_transaction (inventory_transaction_id, business_date, transaction_no, transaction_type_code, plant_id, occurred_at, recorded_at,
                                             source_document_type_code, source_document_id, status_code, idempotency_key) OVERRIDING SYSTEM VALUE
SELECT t.id, t.day, t.kind || '-' || t.id, t.kind, t.plant_id, t.at, t.at, t.source, t.picking_line_id, 'POSTED', t.kind || ':' || t.id
  FROM (SELECT split_tx AS id, day, 'LOT_SPLIT' AS kind, plant_id, at, 'PICKING_LINE' AS source, picking_line_id FROM parents
        UNION ALL SELECT issue_tx, day, 'GOODS_ISSUE', plant_id, at, 'GOODS_ISSUE', picking_line_id FROM parents
        UNION ALL SELECT use_tx, day, 'MATERIAL_CONSUMPTION', plant_id, at, 'MATERIAL_CONSUMPTION', picking_line_id FROM parents WHERE day < current_date - 14) t;

INSERT INTO inventory.inventory_transaction_line (inventory_transaction_id, business_date, line_no, item_id, lot_id, qty, uom_id,
       from_warehouse_id, from_location_id, from_quality_status_code, from_inventory_status_code,
       to_warehouse_id, to_location_id, to_quality_status_code, to_inventory_status_code, ownership_type_code, created_at)
SELECT m.tx, b.day, m.line_no, b.item_id, m.moved, b.bag_qty, b.uom_id,
       m.from_wh, m.from_loc, CASE WHEN m.from_loc IS NOT NULL THEN 'NORMAL' END, CASE WHEN m.from_loc IS NOT NULL THEN 'AVAILABLE' END,
       m.to_wh, m.to_loc, CASE WHEN m.to_loc IS NOT NULL THEN 'NORMAL' END, CASE WHEN m.to_loc IS NOT NULL THEN 'AVAILABLE' END, 'OWNED', b.at
  FROM bags b CROSS JOIN LATERAL (VALUES
    (b.split_tx, 2 * b.n - 1, b.lot_id, b.warehouse_id, b.location_id, NULL::bigint, NULL::bigint),
    (b.split_tx, 2 * b.n, b.bag_id, NULL, NULL, b.warehouse_id, b.location_id),
    (b.issue_tx, b.n, b.bag_id, b.warehouse_id, b.location_id, b.to_warehouse_id, b.to_location_id),
    (CASE WHEN b.used THEN b.use_tx END, b.n, b.bag_id, b.to_warehouse_id, b.to_location_id, NULL, NULL)
  ) m (tx, line_no, moved, from_wh, from_loc, to_wh, to_loc)
 WHERE m.tx IS NOT NULL;

INSERT INTO inventory.inventory_balance (legal_entity_id, business_unit_id, plant_id, warehouse_id, location_id, item_id, lot_id, quality_status_code,
       inventory_status_code, ownership_type_code, on_hand_qty, uom_id, last_transaction_at, created_at, updated_at)
SELECT old.legal_entity_id, old.business_unit_id, old.plant_id, m.warehouse_id, m.location_id, b.item_id, b.bag_id, 'NORMAL', 'AVAILABLE', 'OWNED',
       m.qty, b.uom_id, b.at, b.at, b.at
  FROM bags b JOIN inventory.inventory_balance old ON old.inventory_balance_id = b.balance_id
 CROSS JOIN LATERAL (VALUES (b.warehouse_id, b.location_id, 0::numeric),
                            (b.to_warehouse_id, b.to_location_id, CASE WHEN b.used THEN 0 ELSE b.bag_qty END)) m (warehouse_id, location_id, qty);
UPDATE inventory.inventory_balance b SET on_hand_qty = 0 FROM parents p WHERE b.inventory_balance_id = p.balance_id;

-- 3일 지난 입하 · 봉지 LOT 은 라벨을 찍었다.
INSERT INTO app.document_issue_log (document_type_code, target_type_code, target_id, lot_id, issue_seq, issued_worker_id, issued_at, print_outcome_code, print_reported_at, print_reported_worker_id)
SELECT 'MATERIAL_LOT_LABEL', 'LOT', l.lot_id, l.lot_id, 1, w.worker_id, l.created_at + interval '1 minute', 'SUCCEEDED', l.created_at + interval '2 minutes', w.worker_id
  FROM trace.lot l, (SELECT worker_id FROM mdm.worker ORDER BY worker_id LIMIT 1) w
 WHERE l.source_type_code IN ('INBOUND_RECEIPT_LINE', 'PICKING_SPLIT') AND l.created_at < now() - interval '3 days' ORDER BY l.lot_id;

RESET session_replication_role;
VACUUM ANALYZE trace.lot, trace.lot_relation, inventory.inventory_balance, inventory.inventory_transaction, inventory.inventory_transaction_line, app.document_issue_log;
SELECT count(*) AS "나눈 입하 LOT", (SELECT count(*) FROM bags) AS "봉지 LOT", pg_size_pretty(pg_database_size(current_database())) AS "DB 크기" FROM parents;
