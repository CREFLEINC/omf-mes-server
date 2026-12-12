-- 부하 시험 기준정보를 현장(PL11) 모양으로 채운다(성능 계획 #1395 0-3). ⛔ 부하 DB(scripts/load/load-db.sh) 전용.
-- PL11 의 라인·사출기·금형·작업자는 고객 자료 시드(mes-pl11-line-equipment-mold.sql)에 이미 있다. 여기서는
-- 현장에서 사람이 화면으로 넣는 것만 채운다.
--   · WH21·WH22 를 생산창고로(현장과 같게 — 그래야 W/O 배포가 현장과 같은 LOT 통째 피킹을 탄다)
--   · 교대 S01 07:00~20:00 · S02 20:00~07:00
--   · 라인 기본 위치(재공 WH20 · 제품 WH10 · 불량 WH99) — 비면 W/O 배포가 400 이다
--   · POP 사출기마다 · 창고 POP 3(WH21·WH22·WH31 — 분할 LOT 라벨·반납 입고 화면) · PDA 20(생산창고 10 · 제품창고 5 · 자재창고 5)
--   · 사출 품목 — 사출기 수만큼 반제품(BOM 구성품이 원자재 1~3개 · 단위가 BOM 과 같다)에 1공정(INJ) 라우팅
--   · IQC 기준 — 사출 품목의 원자재마다(구매 입하가 실제 IQC 를 타게)
--   · 시작 재고 — 구성품마다 「W/O 하나 몫 × 1.5」 LOT 을 그 품목을 쓰는 W/O 수 × 4 + 4 개, 생산창고에(「하루 견본」의 첫 행)
\set ON_ERROR_STOP on
\set wo_qty 680
BEGIN;

CREATE TEMP TABLE ld_context ON COMMIT DROP AS
SELECT plant.plant_id, plant.legal_entity_id,
       (now() AT TIME ZONE plant.timezone_code)::date AS business_date,
       (SELECT app_user_id FROM app.app_user WHERE login_id = 'admin') AS admin_user_id
FROM mdm.plant plant
WHERE plant.plant_code = 'PL11';

CREATE TEMP TABLE ld_whole ON COMMIT DROP AS
SELECT warehouse.warehouse_code, warehouse.warehouse_id, warehouse.business_unit_id, location.location_id
FROM mdm.warehouse warehouse
JOIN ld_context c ON c.plant_id = warehouse.plant_id
JOIN mdm.location location ON location.warehouse_id = warehouse.warehouse_id AND location.location_type_code = 'DEFAULT' AND location.is_active
WHERE warehouse.warehouse_code IN ('WH10', 'WH20', 'WH21', 'WH22', 'WH31', 'WH99');

DO $$
BEGIN
  IF (SELECT count(*) FROM ld_context) <> 1 THEN RAISE EXCEPTION 'PL11 이 없습니다'; END IF;
  IF (SELECT count(*) FROM ld_whole) <> 6 THEN RAISE EXCEPTION 'PL11 창고 WH10·20·21·22·31·99 의 기본 위치가 모두 있어야 합니다'; END IF;
END $$;

-- 관리자 데이터 범위 — 공장만 넣으면 세션이 버리므로 사업부와 함께(mes-scenario-data.sql 과 같은 이유).
INSERT INTO app.user_data_scope (app_user_id, business_unit_id, plant_id, created_by)
SELECT c.admin_user_id, plant.business_unit_id, c.plant_id, c.admin_user_id
FROM ld_context c JOIN mdm.plant plant ON plant.plant_id = c.plant_id
WHERE NOT EXISTS (SELECT 1 FROM app.user_data_scope scope
                   WHERE scope.app_user_id = c.admin_user_id AND scope.plant_id = c.plant_id AND scope.business_unit_id = plant.business_unit_id);

UPDATE mdm.warehouse SET warehouse_type_code = 'PRODUCTION', version_no = version_no + 1
 WHERE warehouse_id IN (SELECT warehouse_id FROM ld_whole WHERE warehouse_code IN ('WH21', 'WH22'))
   AND warehouse_type_code <> 'PRODUCTION';

INSERT INTO mdm.shift (plant_id, shift_code, shift_name, start_time, end_time, crosses_midnight, created_by)
SELECT c.plant_id, s.code, s.name, s.start_time, s.end_time, s.crosses, c.admin_user_id
FROM (VALUES ('S01', '주간', TIME '07:00', TIME '20:00', false), ('S02', '야간', TIME '20:00', TIME '07:00', true)) s(code, name, start_time, end_time, crosses)
CROSS JOIN ld_context c
ON CONFLICT (plant_id, shift_code) DO NOTHING;

UPDATE mdm.production_line line
   SET default_wip_location_id = (SELECT location_id FROM ld_whole WHERE warehouse_code = 'WH20'),
       default_fg_location_id = (SELECT location_id FROM ld_whole WHERE warehouse_code = 'WH10'),
       default_scrap_location_id = (SELECT location_id FROM ld_whole WHERE warehouse_code = 'WH99'),
       version_no = line.version_no + 1
  FROM ld_context c
 WHERE line.plant_id = c.plant_id AND line.default_fg_location_id IS NULL;

-- POP — 사출 공정 설비마다.
INSERT INTO mdm.terminal (terminal_code, plant_id, terminal_type_code, status_code, equipment_id, created_by)
SELECT 'LD-POP-' || equipment.equipment_code, c.plant_id, 'POP', 'RUNNING', equipment.equipment_id, c.admin_user_id
FROM mdm.equipment equipment
JOIN ld_context c ON c.plant_id = equipment.plant_id
JOIN mdm.process process ON process.process_id = equipment.process_id AND process.process_code = 'INJ'
ON CONFLICT (terminal_code) DO NOTHING;

INSERT INTO mdm.terminal_process
  (terminal_id, process_id, can_start_work, can_input_material, can_input_result, can_print_label, can_complete_work,
   can_input_inspection, can_cancel_input, can_return_material, can_close_work_order, created_by)
SELECT terminal.terminal_id, equipment.process_id, true, true, true, true, true, false, false, false, true, c.admin_user_id
FROM mdm.terminal terminal
JOIN mdm.equipment equipment ON equipment.equipment_id = terminal.equipment_id
CROSS JOIN ld_context c
WHERE terminal.terminal_code LIKE 'LD-POP-%'
ON CONFLICT (terminal_id, process_id) DO NOTHING;

-- 창고 POP — 공정 없이 창고만. 분할 LOT 라벨(P-01-02)·반납 입고(P-01-03)는 창고가 지정된 POP 에만 열린다.
INSERT INTO mdm.terminal (terminal_code, plant_id, terminal_type_code, status_code, warehouse_id, created_by)
SELECT 'LD-POP-WH-' || whole.warehouse_code, c.plant_id, 'POP', 'RUNNING', whole.warehouse_id, c.admin_user_id
FROM ld_whole whole CROSS JOIN ld_context c
WHERE whole.warehouse_code IN ('WH21', 'WH22', 'WH31')
ON CONFLICT (terminal_code) DO NOTHING;

INSERT INTO mdm.terminal (terminal_code, plant_id, terminal_type_code, status_code, warehouse_id, created_by)
SELECT 'LD-PDA-' || lpad(n::text, 2, '0'), c.plant_id, 'MOBILE', 'RUNNING', whole.warehouse_id, c.admin_user_id
FROM generate_series(1, 20) n
CROSS JOIN ld_context c
JOIN ld_whole whole ON whole.warehouse_code = CASE WHEN n <= 6 THEN 'WH21' WHEN n <= 10 THEN 'WH22' WHEN n <= 15 THEN 'WH10' ELSE 'WH31' END
ON CONFLICT (terminal_code) DO NOTHING;

-- 사출 품목 — 사출기 수만큼.
CREATE TEMP TABLE ld_item ON COMMIT DROP AS
SELECT item.item_id, item.item_code, bom.bom_id, bom.base_qty
FROM mdm.item item
JOIN planning.bom bom ON bom.parent_item_id = item.item_id AND bom.is_default AND bom.status_code = 'CONFIRMED'
JOIN ld_context c ON c.plant_id = bom.plant_id
WHERE item.item_type_code = 'SEMI_FINISHED' AND item.is_active
  AND NOT EXISTS (SELECT 1 FROM planning.routing routing WHERE routing.item_id = item.item_id AND routing.is_default)
  AND (SELECT count(*) FROM planning.bom_component component WHERE component.bom_id = bom.bom_id) BETWEEN 1 AND 3
  AND NOT EXISTS (
    SELECT 1 FROM planning.bom_component component
    JOIN mdm.item part ON part.item_id = component.component_item_id
    WHERE component.bom_id = bom.bom_id
      AND (NOT part.is_active OR part.item_type_code <> 'RAW_MATERIAL' OR component.uom_id <> part.base_uom_id))
ORDER BY item.item_code
LIMIT (SELECT count(*) FROM mdm.terminal WHERE terminal_code LIKE 'LD-POP-%');

INSERT INTO planning.routing (item_id, routing_code, routing_version, status_code, is_default, effective_from, created_by)
SELECT item.item_id, 'LD-RT-' || item.item_code, 1, 'CONFIRMED', true, DATE '2025-01-01', c.admin_user_id
FROM ld_item item CROSS JOIN ld_context c
ON CONFLICT (item_id, routing_code, routing_version) DO NOTHING;

INSERT INTO planning.routing_operation
  (routing_id, operation_seq, process_id, operation_name, mes_managed, material_input_managed,
   production_result_managed, inspection_managed, output_lot_required, equipment_required, mold_required,
   standard_cycle_time_sec, created_by)
SELECT routing.routing_id, 1, process.process_id, '사출', true, true, true, false, true, true, false, 30, c.admin_user_id
FROM ld_item item
CROSS JOIN ld_context c
JOIN planning.routing routing ON routing.item_id = item.item_id AND routing.routing_code = 'LD-RT-' || item.item_code
JOIN mdm.process process ON process.process_code = 'INJ'
ON CONFLICT (routing_id, operation_seq) DO NOTHING;

UPDATE planning.bom_component component
   SET routing_operation_id = operation.routing_operation_id,
       actual_use_process_id = operation.process_id,
       version_no = component.version_no + 1
  FROM ld_item item, planning.routing routing, planning.routing_operation operation
 WHERE component.bom_id = item.bom_id
   AND routing.item_id = item.item_id AND routing.routing_code = 'LD-RT-' || item.item_code
   AND operation.routing_id = routing.routing_id AND operation.operation_seq = 1
   AND component.routing_operation_id IS DISTINCT FROM operation.routing_operation_id;

-- IQC — 사출 품목의 원자재마다 품목 전용 IQC 기준(전수 · 매 LOT). 없으면 입하 검사 요청이 SKIPPED 로만 생긴다.
CREATE TEMP TABLE ld_part ON COMMIT DROP AS
SELECT DISTINCT component.component_item_id AS item_id
FROM ld_item item JOIN planning.bom_component component ON component.bom_id = item.bom_id;

UPDATE mdm.item part SET inspection_required = true, version_no = part.version_no + 1
  FROM ld_part used
 WHERE part.item_id = used.item_id AND NOT part.inspection_required;

INSERT INTO quality.inspection_plan (inspection_plan_code, inspection_plan_name, inspection_type_code, item_id, created_by)
SELECT 'LD-IQC-' || part.item_code, '부하 시험 IQC ' || part.item_code, 'IQC', part.item_id, c.admin_user_id
FROM ld_part used
JOIN mdm.item part ON part.item_id = used.item_id
CROSS JOIN ld_context c
WHERE NOT EXISTS (SELECT 1 FROM quality.inspection_plan plan WHERE plan.inspection_plan_code = 'LD-IQC-' || part.item_code);

INSERT INTO quality.inspection_plan_version
  (inspection_plan_id, plan_version, effective_from, sampling_method_code, inspection_frequency_code, status_code, created_by)
SELECT plan.inspection_plan_id, 1, DATE '2000-01-01', 'FULL', 'EVERY_LOT', 'CONFIRMED', c.admin_user_id
FROM quality.inspection_plan plan CROSS JOIN ld_context c
WHERE plan.inspection_plan_code LIKE 'LD-IQC-%'
  AND NOT EXISTS (SELECT 1 FROM quality.inspection_plan_version version WHERE version.inspection_plan_id = plan.inspection_plan_id);

-- ── 여기부터 만드는 행은 「하루 견본」이다 ──────────────────────────────────────────────
-- 번호를 1,000,000 부터 매겨 기준정보(그 아래)와 가른다. 복제기(clone-days.mjs)는 1,000,000~1,999,999 의 id 만
-- 날마다 옮기므로, 외래키 없는 참조(source_document_id 같은)도 표를 몰라도 함께 맞게 옮겨진다.
-- 시작 재고도 견본이라 복제한 날마다 자기 자재 LOT 을 갖는다(앞날 재고를 끌어 쓰지 않는다).
DO $$
DECLARE s record;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_sequences WHERE schemaname <> 'perf' AND last_value >= 1000000) THEN
    RAISE EXCEPTION '기준정보 번호가 이미 1,000,000 이상입니다 — load-db.sh init 으로 새로 만드세요';
  END IF;
  FOR s IN SELECT schemaname, sequencename FROM pg_sequences WHERE schemaname <> 'perf' LOOP
    PERFORM setval(format('%I.%I', s.schemaname, s.sequencename), 1000000, false);
  END LOOP;
END $$;

CREATE SCHEMA IF NOT EXISTS loadtest;
CREATE TABLE loadtest.template (started_at timestamptz NOT NULL, business_date date NOT NULL, cloned_days int NOT NULL DEFAULT 0);
-- clock_timestamp — 같은 트랜잭션에서 만든 기준정보의 created_at(now()) 보다 뒤다.
INSERT INTO loadtest.template (started_at, business_date) SELECT clock_timestamp(), c.business_date FROM ld_context c;

-- 시작 재고(GR-LOAD-0001) — 생산창고 WH21·WH22 에 번갈아. 시나리오 시드의 시작 재고 전기와 같은 모양.
CREATE TEMP TABLE ld_stock ON COMMIT DROP AS
SELECT row_number() OVER (ORDER BY part.item_code, n) AS seq, part.item_id, part.base_uom_id,
       'LD-STOCK-' || lpad((row_number() OVER (ORDER BY part.item_code, n))::text, 5, '0') AS lot_no,
       ceil(need.per_wo * 1.5) AS qty,
       CASE WHEN n % 2 = 0 THEN 'WH21' ELSE 'WH22' END AS warehouse_code
FROM (
  SELECT component.component_item_id, max(component.required_qty / item.base_qty * :wo_qty) AS per_wo, count(*) AS users
  FROM ld_item item JOIN planning.bom_component component ON component.bom_id = item.bom_id
  GROUP BY component.component_item_id
) need
JOIN mdm.item part ON part.item_id = need.component_item_id
CROSS JOIN LATERAL generate_series(1, (need.users * 4 + 4)::int) n;

DO $$
DECLARE
  c ld_context%ROWTYPE;
  receipt_id bigint;
  transaction_id bigint;
BEGIN
  SELECT * INTO c FROM ld_context;
  IF EXISTS (SELECT 1 FROM logistics.goods_receipt WHERE goods_receipt_no = 'GR-LOAD-0001') THEN
    RAISE NOTICE 'GR-LOAD-0001 이 이미 있어 시작 재고를 건너뜁니다';
    RETURN;
  END IF;

  INSERT INTO logistics.goods_receipt
    (goods_receipt_no, receipt_type_code, plant_id, warehouse_id, receipt_datetime, status_code, remarks, created_by)
  SELECT 'GR-LOAD-0001', 'MATERIAL', c.plant_id, whole.warehouse_id, now(), 'POSTED', '부하 시험 시작 재고', c.admin_user_id
  FROM ld_whole whole WHERE whole.warehouse_code = 'WH21'
  RETURNING goods_receipt_id INTO receipt_id;

  INSERT INTO trace.lot
    (lot_no, item_id, lot_type_code, plant_id, initial_qty, uom_id, source_type_code, source_id, status_code, remarks, created_by)
  SELECT stock.lot_no, stock.item_id, 'MATERIAL', c.plant_id, stock.qty, stock.base_uom_id,
         'GOODS_RECEIPT', receipt_id, 'NORMAL', '부하 시험 시작 재고', c.admin_user_id
  FROM ld_stock stock;

  INSERT INTO inventory.inventory_transaction
    (business_date, transaction_no, transaction_type_code, plant_id, occurred_at,
     source_document_type_code, source_document_id, status_code, idempotency_key, created_by)
  VALUES (c.business_date, 'GR-LOAD-0001', 'GOODS_RECEIPT', c.plant_id, now(),
          'GOODS_RECEIPT', receipt_id, 'POSTED', 'GOODS_RECEIPT:GR-LOAD-0001', c.admin_user_id)
  RETURNING inventory_transaction_id INTO transaction_id;

  INSERT INTO inventory.inventory_transaction_line
    (inventory_transaction_id, business_date, line_no, item_id, lot_id, qty, uom_id,
     to_warehouse_id, to_location_id, to_quality_status_code, to_inventory_status_code,
     ownership_type_code, to_qty_after_transaction, created_by)
  SELECT transaction_id, c.business_date, stock.seq, lot.item_id, lot.lot_id, lot.initial_qty, lot.uom_id,
         whole.warehouse_id, whole.location_id, 'NORMAL', 'AVAILABLE', 'OWNED', lot.initial_qty, c.admin_user_id
  FROM ld_stock stock
  JOIN trace.lot lot ON lot.plant_id = c.plant_id AND lot.lot_no = stock.lot_no
  JOIN ld_whole whole ON whole.warehouse_code = stock.warehouse_code;

  INSERT INTO inventory.inventory_balance
    (legal_entity_id, business_unit_id, plant_id, warehouse_id, location_id, item_id, lot_id,
     quality_status_code, inventory_status_code, ownership_type_code, on_hand_qty, uom_id, last_transaction_at)
  SELECT c.legal_entity_id, whole.business_unit_id, c.plant_id, line.to_warehouse_id, line.to_location_id,
         line.item_id, line.lot_id, line.to_quality_status_code, line.to_inventory_status_code, line.ownership_type_code,
         line.qty, line.uom_id, now()
  FROM inventory.inventory_transaction_line line
  JOIN ld_whole whole ON whole.warehouse_id = line.to_warehouse_id
  WHERE line.inventory_transaction_id = transaction_id AND line.business_date = c.business_date;

  INSERT INTO logistics.goods_receipt_line
    (goods_receipt_id, line_no, item_id, lot_id, receipt_qty, uom_id, quality_status_code,
     inventory_status_code, destination_location_id, inventory_transaction_line_id, created_by)
  SELECT receipt_id, line.line_no, line.item_id, line.lot_id, line.qty, line.uom_id, line.to_quality_status_code,
         line.to_inventory_status_code, line.to_location_id, line.inventory_transaction_line_id, c.admin_user_id
  FROM inventory.inventory_transaction_line line
  WHERE line.inventory_transaction_id = transaction_id AND line.business_date = c.business_date;
END $$;

SELECT 'pop' AS kind, count(*) FROM mdm.terminal WHERE terminal_code LIKE 'LD-POP-%'
UNION ALL SELECT 'iqc-plan', count(*) FROM quality.inspection_plan WHERE inspection_plan_code LIKE 'LD-IQC-%'
UNION ALL SELECT 'pda', count(*) FROM mdm.terminal WHERE terminal_code LIKE 'LD-PDA-%'
UNION ALL SELECT 'routing', count(*) FROM planning.routing WHERE routing_code LIKE 'LD-RT-%'
UNION ALL SELECT 'stock-lot', count(*) FROM trace.lot WHERE lot_no LIKE 'LD-STOCK-%'
UNION ALL SELECT 'production-warehouse', count(*) FROM mdm.warehouse WHERE warehouse_type_code = 'PRODUCTION';

COMMIT;
