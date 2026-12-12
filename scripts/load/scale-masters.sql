-- 부하 시험 기준정보를 현장 규모로 늘린다(성능 계획 #1395 0-3). ⛔ 부하 DB(scripts/load/load-db.sh) 전용.
-- 시나리오 시드(PL13 · plan-wo-01 · pick-wip-01)가 세운 한 대짜리 구성을 본떠 같은 모양으로 늘린다.
--   사출기 80 · 조립 7(설비마다 라인 하나) · POP 87(설비마다) · PDA 20 · 생산 품목 80(라우팅 1공정 · BOM 매핑)
--   · 구성품마다 자재 LOT 하나를 S230 에 넉넉히(1년 소모에도 마르지 않게)
\set ON_ERROR_STOP on
BEGIN;

CREATE TEMP TABLE ld_context ON COMMIT DROP AS
SELECT plant.plant_id, plant.legal_entity_id, plant.business_unit_id AS plant_business_unit_id,
       material.warehouse_id AS material_warehouse_id, material.business_unit_id AS material_business_unit_id,
       (now() AT TIME ZONE plant.timezone_code)::date AS business_date,
       (SELECT app_user_id FROM app.app_user WHERE login_id = 'admin') AS admin_user_id,
       line.default_wip_location_id, line.default_fg_location_id, line.default_scrap_location_id
FROM mdm.plant plant
JOIN mdm.warehouse material ON material.plant_id = plant.plant_id AND material.warehouse_code = 'S230'
JOIN mdm.production_line line ON line.plant_id = plant.plant_id AND line.line_code = 'LINE-A'
WHERE plant.plant_code = 'PL13';

DO $$
BEGIN
  IF (SELECT count(*) FROM ld_context) <> 1 THEN
    RAISE EXCEPTION 'PL13 · S230 · LINE-A 가 없습니다 — 시나리오 시드를 먼저 넣으세요';
  END IF;
END $$;

-- 설비 87대 — 사출 80 · 조립 7. 설비마다 라인 하나(현장 결정 2026-12-11).
CREATE TEMP TABLE ld_equipment ON COMMIT DROP AS
SELECT 'LD-INJ-' || lpad(n::text, 2, '0') AS code, '부하 사출기 ' || n AS name, 'INJECTION_MOLDING' AS type_code, 'INJ' AS process_code
FROM generate_series(1, 80) n
UNION ALL
SELECT 'LD-ASM-' || lpad(n::text, 2, '0'), '부하 조립기 ' || n, 'PRESS', 'ASM'
FROM generate_series(1, 7) n;

INSERT INTO mdm.production_line
  (plant_id, line_code, line_name, line_type_code, default_wip_location_id, default_fg_location_id, default_scrap_location_id, created_by)
SELECT c.plant_id, e.code, e.name, 'LINE', c.default_wip_location_id, c.default_fg_location_id, c.default_scrap_location_id, c.admin_user_id
FROM ld_equipment e CROSS JOIN ld_context c
ON CONFLICT (plant_id, line_code) DO NOTHING;

INSERT INTO mdm.equipment
  (plant_id, equipment_code, equipment_name, equipment_type_code, status_code, production_line_id, process_id, created_by)
SELECT c.plant_id, e.code, e.name, e.type_code, 'IN_SERVICE', line.production_line_id, process.process_id, c.admin_user_id
FROM ld_equipment e
CROSS JOIN ld_context c
JOIN mdm.production_line line ON line.plant_id = c.plant_id AND line.line_code = e.code
JOIN mdm.process process ON process.process_code = e.process_code
ON CONFLICT (plant_id, equipment_code) DO NOTHING;

-- POP 87대(설비마다) · PDA 20대(창고 넷에 나눠).
INSERT INTO mdm.terminal (terminal_code, plant_id, terminal_type_code, status_code, equipment_id, created_by)
SELECT 'LD-POP-' || substr(e.code, 4), c.plant_id, 'POP', 'RUNNING', equipment.equipment_id, c.admin_user_id
FROM ld_equipment e
CROSS JOIN ld_context c
JOIN mdm.equipment equipment ON equipment.plant_id = c.plant_id AND equipment.equipment_code = e.code
ON CONFLICT (terminal_code) DO NOTHING;

INSERT INTO mdm.terminal_process
  (terminal_id, process_id, can_start_work, can_input_material, can_input_result, can_print_label, can_complete_work,
   can_input_inspection, can_cancel_input, can_return_material, created_by)
SELECT terminal.terminal_id, equipment.process_id, true, true, true, true, true, false, false, false, c.admin_user_id
FROM mdm.terminal terminal
JOIN mdm.equipment equipment ON equipment.equipment_id = terminal.equipment_id
CROSS JOIN ld_context c
WHERE terminal.terminal_code LIKE 'LD-POP-%'
ON CONFLICT (terminal_id, process_id) DO NOTHING;

INSERT INTO mdm.terminal (terminal_code, plant_id, terminal_type_code, status_code, warehouse_id, created_by)
SELECT 'LD-PDA-' || lpad(n::text, 2, '0'), c.plant_id, 'MOBILE', 'RUNNING', warehouse.warehouse_id, c.admin_user_id
FROM generate_series(1, 20) n
CROSS JOIN ld_context c
JOIN mdm.warehouse warehouse
  ON warehouse.plant_id = c.plant_id
 AND warehouse.warehouse_code = (ARRAY['S230', 'S230', 'S530', 'S210', 'S220'])[1 + n % 5]
ON CONFLICT (terminal_code) DO NOTHING;

-- 생산 품목 80 — 확정 기본 BOM 이 있고 구성품이 모두 활성인 완제품 중 구성품 1~6개.
CREATE TEMP TABLE ld_item ON COMMIT DROP AS
SELECT item.item_id, item.item_code, bom.bom_id
FROM mdm.item item
JOIN planning.bom bom ON bom.parent_item_id = item.item_id AND bom.is_default AND bom.status_code = 'CONFIRMED'
WHERE item.item_type_code = 'FINISHED' AND item.is_active
  AND NOT EXISTS (SELECT 1 FROM planning.routing routing WHERE routing.item_id = item.item_id AND routing.is_default)
  AND (SELECT count(*) FROM planning.bom_component component WHERE component.bom_id = bom.bom_id) BETWEEN 1 AND 6
  AND NOT EXISTS (SELECT 1 FROM planning.bom_component component
        JOIN mdm.item part ON part.item_id = component.component_item_id
       WHERE component.bom_id = bom.bom_id AND NOT part.is_active)
ORDER BY item.item_code
LIMIT 80;

DO $$
BEGIN
  IF (SELECT count(*) FROM ld_item) < 80 THEN
    RAISE EXCEPTION '생산 품목 후보가 80개 미만입니다(%)', (SELECT count(*) FROM ld_item);
  END IF;
END $$;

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
       version_no = component.version_no + 1,
       updated_by = c.admin_user_id
  FROM ld_item item, ld_context c, planning.routing routing, planning.routing_operation operation
 WHERE component.bom_id = item.bom_id
   AND routing.item_id = item.item_id AND routing.routing_code = 'LD-RT-' || item.item_code
   AND operation.routing_id = routing.routing_id AND operation.operation_seq = 1
   AND component.routing_operation_id IS DISTINCT FROM operation.routing_operation_id;

-- 시작 재고 — 구성품마다 LOT 하나(GR-LOAD-0001). 시나리오 시드의 시작 재고 전기와 같은 모양이다.
CREATE TEMP TABLE ld_stock ON COMMIT DROP AS
SELECT row_number() OVER (ORDER BY part.item_code) AS seq, part.item_id, part.base_uom_id,
       'LD-S230-' || lpad((row_number() OVER (ORDER BY part.item_code))::text, 4, '0') AS lot_no
FROM (SELECT DISTINCT component.component_item_id FROM ld_item item
      JOIN planning.bom_component component ON component.bom_id = item.bom_id) parts
JOIN mdm.item part ON part.item_id = parts.component_item_id;

DO $$
DECLARE
  c ld_context%ROWTYPE;
  target_location_id bigint;
  receipt_id bigint;
  transaction_id bigint;
BEGIN
  SELECT * INTO c FROM ld_context;
  IF EXISTS (SELECT 1 FROM logistics.goods_receipt WHERE goods_receipt_no = 'GR-LOAD-0001') THEN
    RAISE NOTICE 'GR-LOAD-0001 이 이미 있어 시작 재고를 건너뜁니다';
    RETURN;
  END IF;
  SELECT location_id INTO target_location_id FROM mdm.location
   WHERE warehouse_id = c.material_warehouse_id AND is_active
     AND location_code = (SELECT location_prefix FROM mdm.warehouse WHERE warehouse_id = c.material_warehouse_id) || '-S230-01';
  IF target_location_id IS NULL THEN RAISE EXCEPTION 'S230-01 활성 위치가 없습니다'; END IF;

  INSERT INTO logistics.goods_receipt
    (goods_receipt_no, receipt_type_code, plant_id, warehouse_id, receipt_datetime, status_code, remarks, created_by)
  VALUES ('GR-LOAD-0001', 'MATERIAL', c.plant_id, c.material_warehouse_id, now(), 'POSTED', '부하 시험 시작 재고', c.admin_user_id)
  RETURNING goods_receipt_id INTO receipt_id;

  INSERT INTO trace.lot
    (lot_no, item_id, lot_type_code, plant_id, initial_qty, uom_id, source_type_code, source_id, status_code, remarks, created_by)
  SELECT stock.lot_no, stock.item_id, 'MATERIAL', c.plant_id, 100000000, stock.base_uom_id,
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
         c.material_warehouse_id, target_location_id, 'NORMAL', 'AVAILABLE', 'OWNED', lot.initial_qty, c.admin_user_id
  FROM ld_stock stock
  JOIN trace.lot lot ON lot.plant_id = c.plant_id AND lot.lot_no = stock.lot_no;

  INSERT INTO inventory.inventory_balance
    (legal_entity_id, business_unit_id, plant_id, warehouse_id, location_id, item_id, lot_id,
     quality_status_code, inventory_status_code, ownership_type_code, on_hand_qty, uom_id, last_transaction_at)
  SELECT c.legal_entity_id, c.material_business_unit_id, c.plant_id, line.to_warehouse_id, line.to_location_id,
         line.item_id, line.lot_id, line.to_quality_status_code, line.to_inventory_status_code, line.ownership_type_code,
         line.qty, line.uom_id, now()
  FROM inventory.inventory_transaction_line line
  WHERE line.inventory_transaction_id = transaction_id AND line.business_date = c.business_date;

  INSERT INTO logistics.goods_receipt_line
    (goods_receipt_id, line_no, item_id, lot_id, receipt_qty, uom_id, quality_status_code,
     inventory_status_code, destination_location_id, inventory_transaction_line_id, created_by)
  SELECT receipt_id, line.line_no, line.item_id, line.lot_id, line.qty, line.uom_id, line.to_quality_status_code,
         line.to_inventory_status_code, line.to_location_id, line.inventory_transaction_line_id, c.admin_user_id
  FROM inventory.inventory_transaction_line line
  WHERE line.inventory_transaction_id = transaction_id AND line.business_date = c.business_date;
END $$;

SELECT 'equipment' AS kind, count(*) FROM mdm.equipment WHERE equipment_code LIKE 'LD-%'
UNION ALL SELECT 'pop', count(*) FROM mdm.terminal WHERE terminal_code LIKE 'LD-POP-%'
UNION ALL SELECT 'pda', count(*) FROM mdm.terminal WHERE terminal_code LIKE 'LD-PDA-%'
UNION ALL SELECT 'routing', count(*) FROM planning.routing WHERE routing_code LIKE 'LD-RT-%'
UNION ALL SELECT 'stock-lot', count(*) FROM trace.lot WHERE lot_no LIKE 'LD-S230-%';

COMMIT;
