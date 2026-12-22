-- 개발(테스트) 서버 전용: 거래 데이터 비우기 (사용자 결정 2026-12-22 「거래 데이터만」)
-- 지움: P/O · 입하/입고 · ERP W/O · 생산계획 · MES W/O · 실적 · 출고요청/피킹/출고/수령/적치 · 이동 · 수주/출하요청 · 보충 실행 ·
--       그 문서의 검사 의뢰(W/O · 출하요청 · 입하 LOT 대상) · ERP 송신 대기 · 추적 송신
-- 남김: 기초정보(mdm · BOM · 라우팅 · 설정) · 사용자/단말 · LOT · 재고 잔액 · 재고 원장 · 기초 재고(직접 등록)와 그 결재·검사
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL session_replication_role = replica;

CREATE TEMP TABLE tgt(t regclass) ON COMMIT DROP;
INSERT INTO tgt SELECT x::regclass FROM unnest(ARRAY['logistics.asn','logistics.asn_line','logistics.goods_issue','logistics.goods_issue_line','logistics.goods_issue_spare_line','logistics.goods_receipt','logistics.goods_receipt_line','logistics.in_transit_resolution','logistics.inbound_receipt','logistics.inbound_receipt_line','logistics.inbound_receipt_po_allocation','logistics.inbound_variance','logistics.material_issue_request','logistics.material_issue_request_line','logistics.picking_line','logistics.picking_order','logistics.purchase_order','logistics.purchase_order_line','logistics.putaway_task','logistics.recycle_entry','logistics.replenishment_run','logistics.replenishment_run_line','logistics.sales_order','logistics.sales_order_line','logistics.shipment','logistics.shipment_line','logistics.shipment_lot_allocation','logistics.shipment_request','logistics.shipment_request_line','logistics.shipment_request_lot','logistics.shopfloor_receipt','logistics.shopfloor_receipt_line','logistics.stock_transfer','logistics.stock_transfer_line','logistics.subcontract_issue','logistics.subcontract_order','logistics.subcontract_receipt','logistics.subcontract_reconciliation','planning.production_order','planning.production_order_change_field','planning.production_plan','production.material_consumption','production.material_loss','production.material_purge','production.material_return','production.material_return_line','production.material_usage_allocation','production.operation_handover','production.operation_handover_line','production.precheck_decision','production.production_order_acknowledgement','production.production_result','production.production_result_lot_allocation','production.production_result_worker_allocation','production.repair_execution','production.wip_lot_adjustment','production.work_order','production.work_order_close_adjustment','production.work_order_dependency','production.work_order_final_close','production.work_order_resource_assignment','production.work_order_transfer_plan','production.work_session','production.work_session_event','production.work_session_worker','quality.concession','quality.defect_record','quality.disposition_decision','quality.inspection_request_manual','quality.inspection_sheet','quality.inspection_sheet_event','quality.inspection_sheet_item_result','quality.inspection_sheet_ng','quality.inspection_sheet_step_result','quality.inspection_xrf_reading','quality.inspection_xrf_value','quality.nonconformance','quality.nonconformance_lot','quality.oqc_serial_result','quality.repair_result','quality.sorting_result','inventory.inventory_reservation','trace.material_lot_po_plan','trace.product_lot_split','integration.erp_move_day','integration.erp_move_day_line','integration.erp_outbound_row','integration.tracking_transmission','integration.tracking_transmission_document','integration.tracking_transmission_shortage','trace.inbound_lot','trace.inbound_lot_event','app.document_issue_log']) x;
-- 연쇄 삭제를 허용하는 곳(지울 문서의 자식) — 여기 밖에서 NOT NULL 고아가 나오면 멈춘다
CREATE TEMP TABLE cascadable(t regclass) ON COMMIT DROP;
INSERT INTO cascadable SELECT t FROM tgt;
INSERT INTO cascadable SELECT c.oid::regclass FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
 WHERE n.nspname='quality' AND c.relname IN ('inspection_request','inspection_request_event','inspection_result','inspection_result_lot','inspection_measurement','inspection_request_manual','nonconformance','nonconformance_lot','lot_four_m_change');

DO $$ DECLARE r record; n bigint; BEGIN
  -- 1) 검사 의뢰: 지울 문서를 대상으로 한 것만
  DELETE FROM quality.inspection_request WHERE target_type_code IN ('WORK_ORDER','SHIPMENT_REQUEST','INBOUND_LOT');
  GET DIAGNOSTICS n = ROW_COUNT; RAISE NOTICE 'DEL quality.inspection_request(문서 대상) = %', n;
  -- 2) 대상 표 통째
  FOR r IN SELECT t FROM tgt ORDER BY t::text LOOP
    EXECUTE format('DELETE FROM %s', r.t); GET DIAGNOSTICS n = ROW_COUNT;
    IF n > 0 THEN RAISE NOTICE 'DEL % = %', r.t, n; END IF;
  END LOOP;
  -- 3) 지운 피킹·예약이 잡고 있던 재고를 푼다
  UPDATE inventory.inventory_balance SET picked_qty = 0, reserved_qty = 0, updated_at = now()
   WHERE picked_qty <> 0 OR reserved_qty <> 0;
  GET DIAGNOSTICS n = ROW_COUNT; RAISE NOTICE 'UPD inventory_balance 피킹/예약 풀기 = %', n;
END $$;

-- 4) 고아 정리: 비울 수 있는 칸은 NULL, NOT NULL 이면 연쇄 허용 표에서만 삭제, 아니면 멈춤. 바뀌지 않을 때까지 반복
DO $$ DECLARE r record; n bigint; changed boolean := true; rounds int := 0; cond text; nullable boolean; BEGIN
  WHILE changed AND rounds < 10 LOOP
    changed := false; rounds := rounds + 1;
    FOR r IN SELECT c.conrelid::regclass child, c.confrelid::regclass parent, c.conkey, c.confkey FROM pg_constraint c JOIN pg_class cc ON cc.oid=c.conrelid JOIN pg_class pc ON pc.oid=c.confrelid WHERE c.contype='f' AND c.conparentid = 0 AND NOT cc.relispartition AND NOT pc.relispartition LOOP
      SELECT string_agg(format('ch.%I IS NOT NULL', a.attname), ' AND ') || ' AND NOT EXISTS (SELECT 1 FROM ' || r.parent::text || ' p WHERE ' ||
             string_agg(format('p.%I = ch.%I', pa.attname, a.attname), ' AND ') || ')',
             bool_and(NOT a.attnotnull)
        INTO cond, nullable
        FROM unnest(r.conkey, r.confkey) k(ck, pk)
        JOIN pg_attribute a ON a.attrelid = r.child AND a.attnum = k.ck
        JOIN pg_attribute pa ON pa.attrelid = r.parent AND pa.attnum = k.pk;
      EXECUTE format('SELECT count(*) FROM %s ch WHERE %s', r.child, cond) INTO n;
      CONTINUE WHEN n = 0;
      changed := true;
      IF nullable AND NOT EXISTS (SELECT 1 FROM cascadable WHERE t = r.child) THEN
        EXECUTE format('UPDATE %s ch SET %s WHERE %s', r.child,
          (SELECT string_agg(format('%I = NULL', a.attname), ', ') FROM unnest(r.conkey) ck JOIN pg_attribute a ON a.attrelid=r.child AND a.attnum=ck), cond);
        RAISE NOTICE 'NULL %(→%) = %', r.child, r.parent, n;
      ELSIF EXISTS (SELECT 1 FROM cascadable WHERE t = r.child) THEN
        EXECUTE format('DELETE FROM %s ch WHERE %s', r.child, cond);
        RAISE NOTICE 'CASCADE DEL %(→%) = %', r.child, r.parent, n;
      ELSE
        RAISE EXCEPTION '남길 표 % 에 지운 % 를 가리키는 NOT NULL 행 % 건 — 멈춘다', r.child, r.parent, n;
      END IF;
    END LOOP;
  END LOOP;
  IF changed THEN RAISE EXCEPTION '고아 정리가 10회 안에 끝나지 않았다'; END IF;
  RAISE NOTICE '고아 정리 끝 (반복 %)', rounds;
END $$;

SET LOCAL session_replication_role = origin;
SELECT 'work_order' t, count(*) FROM production.work_order UNION ALL SELECT 'production_order', count(*) FROM planning.production_order
UNION ALL SELECT 'purchase_order', count(*) FROM logistics.purchase_order UNION ALL SELECT 'goods_issue', count(*) FROM logistics.goods_issue
UNION ALL SELECT 'lot', count(*) FROM trace.lot UNION ALL SELECT 'inventory_balance', count(*) FROM inventory.inventory_balance
UNION ALL SELECT 'inspection_request', count(*) FROM quality.inspection_request UNION ALL SELECT 'stock_direct_registration', count(*) FROM inventory.stock_direct_registration
UNION ALL SELECT 'item', count(*) FROM mdm.item UNION ALL SELECT 'bom', count(*) FROM planning.bom UNION ALL SELECT 'terminal', count(*) FROM mdm.terminal;
SELECT sum(on_hand_qty) on_hand, sum(picked_qty) picked, sum(available_qty) avail FROM inventory.inventory_balance;
\if :{?dry}
ROLLBACK;
\echo DRY-RUN 롤백
\else
COMMIT;
\echo 커밋
\endif
