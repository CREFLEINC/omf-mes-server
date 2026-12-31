\set ON_ERROR_STOP on
BEGIN;
SET LOCAL search_path = pg_catalog, pg_temp;
DO $$
BEGIN
  -- 세션 SET이나 실행 인수로 위조할 수 없는 DB별 영구 설정만 읽는다.
  IF NOT EXISTS (
    SELECT FROM pg_db_role_setting r JOIN pg_database d ON d.oid=r.setdatabase
    CROSS JOIN pg_control_system() c
    WHERE d.datname=current_database() AND r.setrole=0
      AND format('omf.reset_test=2199:%s:%s',c.system_identifier,d.datname)=ANY(r.setconfig)
  ) THEN
    RAISE EXCEPTION '허용된 테스트 DB가 아닙니다';
  END IF;
END $$;

-- API와 배치를 멈춘 상태에서만 실행한다. 파티션은 부모와 함께 잠근다.
SET LOCAL lock_timeout = '5s';
CREATE TEMP TABLE counts(rel regclass PRIMARY KEY, expected bigint);
DO $$
DECLARE r regclass; n bigint;
BEGIN
  FOR r IN SELECT c.oid::regclass FROM pg_class c JOIN pg_namespace s ON s.oid=c.relnamespace
    WHERE c.relkind IN ('r','p') AND NOT c.relispartition
      AND s.nspname IN ('app','audit','integration','inventory','logistics','maintenance','mdm','planning','production','quality','trace')
    ORDER BY c.oid
  LOOP
    EXECUTE format('LOCK TABLE %s IN SHARE ROW EXCLUSIVE MODE',r);
    EXECUTE format('SELECT count(*) FROM %s',r) INTO n;
    INSERT INTO counts VALUES(r,n);
  END LOOP;
END $$;

-- 부모부터 대상을 고정한 뒤 역순으로 삭제한다. 혼합 표도 남길 행 수를 미리 계산한다.
CREATE TEMP TABLE targets(kind text, id bigint, PRIMARY KEY(kind,id));
CREATE TEMP TABLE steps(seq int GENERATED ALWAYS AS IDENTITY, rel regclass UNIQUE, predicate text, n bigint);
CREATE TEMP TABLE keys_to_clear(k text PRIMARY KEY);
CREATE FUNCTION pg_temp.hit(text,bigint) RETURNS boolean LANGUAGE sql STABLE AS
'SELECT EXISTS (SELECT FROM targets WHERE kind=$1 AND id=$2)';
CREATE FUNCTION pg_temp.mark(r regclass, p text DEFAULT 'true') RETURNS void LANGUAGE plpgsql AS $$
DECLARE t text; n bigint;
BEGIN
  SELECT relname INTO t FROM pg_class WHERE oid=r;
  EXECUTE format('SELECT count(*) FROM %s WHERE %s',r,p) INTO n;
  INSERT INTO steps(rel,predicate,n) VALUES(r,p,n);
  UPDATE counts SET expected=expected-n WHERE rel=r;
  IF NOT FOUND THEN RAISE EXCEPTION '집계 누락 %',r; END IF;
  IF EXISTS (SELECT FROM pg_attribute WHERE attrelid=r AND attname=t||'_id') THEN
    EXECUTE format('INSERT INTO targets SELECT %L,%I FROM %s WHERE %s ON CONFLICT DO NOTHING',upper(t),t||'_id',r,p);
    -- 이후 추가되는 다형 참조와 하위 행 삭제가 처음 선택한 집합을 바꾸지 않게 한다.
    IF p <> 'true' AND t <> 'inventory_transaction' THEN
      UPDATE steps SET predicate=format('pg_temp.hit(%L,%I)',upper(t),t||'_id') WHERE rel=r;
    END IF;
  END IF;
  IF r <> 'app.idempotency_record'::regclass AND EXISTS (SELECT FROM pg_attribute WHERE attrelid=r AND attname='idempotency_key') THEN
    EXECUTE format('INSERT INTO keys_to_clear SELECT idempotency_key::text FROM %s WHERE %s ON CONFLICT DO NOTHING',r,p);
  END IF;
END $$;

SELECT pg_temp.mark('trace.lot', $p$source_type_code IN ('WORK_ORDER','PRODUCTION_RESULT','PICKING_SPLIT','GOODS_ISSUE_SPLIT','PRODUCT_LOT_SPLIT') OR source_type_code='REWORK_SPLIT'$p$);

CREATE TEMP TABLE tx AS
SELECT inventory_transaction_id,business_date FROM inventory.inventory_transaction
WHERE transaction_type_code IN ('IN_PROCESS_INPUT','PRODUCTION_OUTPUT','MATERIAL_RETURN','SHOPFLOOR_RECEIPT',
  'CLOSE_FILL','CLOSE_PRODUCTION_LOT_RETURN')
 OR (transaction_type_code='GOODS_ISSUE' AND source_document_id IN
   (SELECT goods_issue_id FROM logistics.goods_issue WHERE issue_type_code='PRODUCTION'))
 OR (transaction_type_code='LOT_SPLIT' AND source_document_type_code IN ('PICKING_LINE','GOODS_ISSUE_SPLIT'))
UNION
SELECT inventory_transaction_id,business_date FROM inventory.inventory_transaction_line
WHERE pg_temp.hit('LOT',lot_id);

-- 아래 세 유형은 LOT 조건으로만 tx에 추가된다. 자재 거래가 함께 지워지지 않도록 한다.
DO $$
DECLARE mixed_no text;
BEGIN
  SELECT string_agg(t.transaction_no, ', ' ORDER BY t.transaction_no) INTO mixed_no
  FROM tx JOIN inventory.inventory_transaction t USING(inventory_transaction_id,business_date)
  WHERE t.transaction_type_code IN ('GOODS_RECEIPT','STOCK_TRANSFER','STOCK_DIRECT_REGISTRATION')
    AND EXISTS (SELECT FROM inventory.inventory_transaction_line l
      WHERE (l.inventory_transaction_id,l.business_date)=(t.inventory_transaction_id,t.business_date)
        AND l.lot_id IS NOT NULL AND NOT pg_temp.hit('LOT',l.lot_id));
  IF mixed_no IS NOT NULL THEN
    RAISE EXCEPTION '삭제할 LOT과 남길 LOT이 섞인 혼합 거래: %',mixed_no;
  END IF;
END $$;

-- 분할 부모도 잔량 복원에 포함하도록 거래의 모든 줄을 모은다.
CREATE TEMP TABLE affected AS
SELECT DISTINCT lot_id FROM inventory.inventory_transaction_line JOIN tx USING(inventory_transaction_id,business_date)
WHERE lot_id IS NOT NULL;

DO $$
DECLARE ledger text := '(inventory_transaction_id,business_date) IN (SELECT * FROM tx)';
  ref text := 'pg_temp.hit(target_type_code,target_id)';
  history text := $p$pg_temp.hit('LOT',lot_id) OR pg_temp.hit(source_document_type_code,source_document_id)$p$;
BEGIN
  IF EXISTS (SELECT FROM inventory.inventory_transaction_line WHERE pg_temp.hit('LOT',lot_id)
      AND (inventory_transaction_id,business_date) NOT IN (SELECT * FROM tx))
    OR EXISTS (SELECT FROM logistics.putaway_task WHERE (shopfloor_receipt_line_id IS NOT NULL OR material_return_line_id IS NOT NULL)
      AND inventory_transaction_line_id IS NOT NULL) THEN
    RAISE EXCEPTION '남길 거래와 생산 LOT 또는 완료 적치가 연결됨. 범위 확인 필요';
  END IF;
  PERFORM pg_temp.mark('inventory.inventory_transaction',ledger);
  PERFORM pg_temp.mark('inventory.inventory_transaction_line',ledger);
  PERFORM pg_temp.mark('planning.production_plan');
  PERFORM pg_temp.mark('production.work_order');
  INSERT INTO targets SELECT 'WORK_ORDER_CLOSING',work_order_id FROM production.work_order;
  PERFORM pg_temp.mark('production.work_order_dependency');
  PERFORM pg_temp.mark('production.work_order_resource_assignment');
  PERFORM pg_temp.mark('production.work_order_final_close');
  PERFORM pg_temp.mark('production.work_order_auto_finalize_attempt');
  PERFORM pg_temp.mark('production.work_session');
  PERFORM pg_temp.mark('production.work_session_event');
  PERFORM pg_temp.mark('production.work_session_worker');
  PERFORM pg_temp.mark('production.operation_handover');
  PERFORM pg_temp.mark('production.operation_handover_line');
  PERFORM pg_temp.mark('production.precheck_decision');
  PERFORM pg_temp.mark('maintenance.tool_usage','work_order_id IS NOT NULL');
  PERFORM pg_temp.mark('app.notice','target_work_order_id IS NOT NULL');
  PERFORM pg_temp.mark('app.notice_acknowledgement',$p$pg_temp.hit('NOTICE',notice_id)$p$);
  PERFORM pg_temp.mark('logistics.material_issue_request',$p$request_type_code IN ('WORK_ORDER','REPLENISHMENT') OR work_order_id IS NOT NULL OR demand_work_order_id IS NOT NULL
    OR material_issue_request_id IN (SELECT material_issue_request_id FROM production.work_order_transfer_plan)
    OR material_issue_request_id IN (SELECT material_issue_request_id FROM logistics.material_issue_request_line JOIN logistics.material_issue_request_line_demand USING(material_issue_request_line_id))$p$);
  PERFORM pg_temp.mark('logistics.replenishment_run_line',$p$pg_temp.hit('MATERIAL_ISSUE_REQUEST',material_issue_request_id)$p$);
  PERFORM pg_temp.mark('production.work_order_transfer_plan');
  PERFORM pg_temp.mark('logistics.material_issue_request_line',$p$pg_temp.hit('MATERIAL_ISSUE_REQUEST',material_issue_request_id)$p$);
  PERFORM pg_temp.mark('logistics.material_issue_request_line_demand',$p$pg_temp.hit('MATERIAL_ISSUE_REQUEST_LINE',material_issue_request_line_id)$p$);
  PERFORM pg_temp.mark('logistics.picking_order','pg_temp.hit(source_document_type_code,source_document_id)');
  PERFORM pg_temp.mark('inventory.inventory_reservation',$p$pg_temp.hit(source_document_type_code,source_document_id) OR inventory_reservation_id IN
    (SELECT inventory_reservation_id FROM logistics.picking_line WHERE pg_temp.hit('PICKING_ORDER',picking_order_id))$p$);
  PERFORM pg_temp.mark('logistics.picking_line',$p$pg_temp.hit('PICKING_ORDER',picking_order_id)$p$);
  PERFORM pg_temp.mark('logistics.goods_issue',$p$issue_type_code='PRODUCTION'$p$);
  PERFORM pg_temp.mark('logistics.goods_issue_line',$p$pg_temp.hit('GOODS_ISSUE',goods_issue_id)$p$);
  PERFORM pg_temp.mark('logistics.picking_cart',$p$pg_temp.hit('PICKING_ORDER',picking_order_id)$p$);
  PERFORM pg_temp.mark('logistics.picking_cart_lot',$p$pg_temp.hit('PICKING_CART',picking_cart_id)$p$);
  INSERT INTO targets SELECT 'GOODS_ISSUE_SPLIT',id FROM targets WHERE kind='GOODS_ISSUE_LINE';
  PERFORM pg_temp.mark('logistics.in_transit_resolution',$p$pg_temp.hit('GOODS_ISSUE_LINE',goods_issue_line_id)$p$);
  PERFORM pg_temp.mark('logistics.shopfloor_receipt');
  PERFORM pg_temp.mark('logistics.shopfloor_receipt_line');
  PERFORM pg_temp.mark('production.material_consumption');
  PERFORM pg_temp.mark('production.material_loss');
  PERFORM pg_temp.mark('production.material_purge');
  PERFORM pg_temp.mark('production.work_order_close_adjustment');
  PERFORM pg_temp.mark('production.material_return');
  PERFORM pg_temp.mark('production.material_return_line');
  PERFORM pg_temp.mark('logistics.putaway_task','shopfloor_receipt_line_id IS NOT NULL OR material_return_line_id IS NOT NULL');
  PERFORM pg_temp.mark('production.work_order_result_total');
  PERFORM pg_temp.mark('production.production_result');
  PERFORM pg_temp.mark('production.material_usage_allocation');
  PERFORM pg_temp.mark('production.production_result_worker_allocation');
  PERFORM pg_temp.mark('production.production_result_lot_allocation');
  PERFORM pg_temp.mark('production.wip_lot_adjustment',$p$pg_temp.hit('LOT',lot_id)$p$);
  PERFORM pg_temp.mark('inventory.inventory_count',$p$status_code='IN_PROGRESS'$p$);
  PERFORM pg_temp.mark('inventory.inventory_count_line',$p$pg_temp.hit('INVENTORY_COUNT',inventory_count_id)$p$);
  PERFORM pg_temp.mark('quality.inspection_request',$p$inspection_type_code <> 'IQC' AND (work_order_id IS NOT NULL OR production_result_id IS NOT NULL OR pg_temp.hit('LOT',lot_id) OR pg_temp.hit(target_type_code,target_id))$p$);
  PERFORM pg_temp.mark('quality.inspection_request_lot',$p$pg_temp.hit('INSPECTION_REQUEST',inspection_request_id)$p$);
  PERFORM pg_temp.mark('quality.inspection_request_manual',$p$pg_temp.hit('INSPECTION_REQUEST',inspection_request_id)$p$);
  PERFORM pg_temp.mark('quality.lot_four_m_change',$p$pg_temp.hit('LOT',lot_id)$p$);
  PERFORM pg_temp.mark('quality.inspection_result',$p$pg_temp.hit('INSPECTION_REQUEST',inspection_request_id)$p$);
  PERFORM pg_temp.mark('quality.inspection_request_event',$p$pg_temp.hit('INSPECTION_REQUEST',inspection_request_id)$p$);
  PERFORM pg_temp.mark('quality.inspection_result_lot',$p$pg_temp.hit('INSPECTION_RESULT',inspection_result_id)$p$);
  PERFORM pg_temp.mark('quality.inspection_measurement',$p$pg_temp.hit('INSPECTION_RESULT',inspection_result_id)$p$);
  PERFORM pg_temp.mark('quality.defect_record',$p$work_order_id IS NOT NULL OR production_result_id IS NOT NULL OR pg_temp.hit('INSPECTION_RESULT',inspection_result_id) OR pg_temp.hit('LOT',lot_id)$p$);
  PERFORM pg_temp.mark('quality.repair_result',$p$work_order_id IS NOT NULL OR pg_temp.hit('DEFECT_RECORD',defect_record_id)$p$);
  PERFORM pg_temp.mark('production.repair_execution',$p$pg_temp.hit('DEFECT_RECORD',defect_record_id)$p$);
  PERFORM pg_temp.mark('quality.nonconformance',$p$work_order_id IS NOT NULL OR pg_temp.hit('INSPECTION_REQUEST',inspection_request_id) OR pg_temp.hit('INSPECTION_RESULT',inspection_result_id)$p$);
  PERFORM pg_temp.mark('quality.nonconformance_lot',$p$pg_temp.hit('NONCONFORMANCE',nonconformance_id)$p$);
  PERFORM pg_temp.mark('quality.disposition_decision',$p$pg_temp.hit('NONCONFORMANCE',nonconformance_id)$p$);
  PERFORM pg_temp.mark('quality.sorting_result',$p$pg_temp.hit('DISPOSITION_DECISION',disposition_decision_id)$p$);
  PERFORM pg_temp.mark('quality.concession',$p$pg_temp.hit('NONCONFORMANCE',nonconformance_id)$p$);
  PERFORM pg_temp.mark('trace.serial_number',$p$pg_temp.hit('LOT',lot_id)$p$);
  PERFORM pg_temp.mark('trace.serial_component_relation','work_order_id IS NOT NULL');
  PERFORM pg_temp.mark('quality.oqc_serial_result',$p$pg_temp.hit('INSPECTION_RESULT',inspection_result_id)$p$);
  PERFORM pg_temp.mark('quality.inspection_sheet',$p$work_order_id IS NOT NULL OR pg_temp.hit('LOT',lot_id)$p$);
  PERFORM pg_temp.mark('quality.inspection_sheet_event',$p$pg_temp.hit('INSPECTION_SHEET',inspection_sheet_id)$p$);
  PERFORM pg_temp.mark('quality.inspection_sheet_ng',$p$pg_temp.hit('INSPECTION_SHEET',inspection_sheet_id)$p$);
  PERFORM pg_temp.mark('quality.inspection_sheet_item_result',$p$pg_temp.hit('INSPECTION_SHEET',inspection_sheet_id)$p$);
  PERFORM pg_temp.mark('quality.inspection_sheet_step_result',$p$pg_temp.hit('INSPECTION_SHEET',inspection_sheet_id)$p$);
  PERFORM pg_temp.mark('trace.product_lot_split',$p$pg_temp.hit('LOT',parent_lot_id)$p$);
  PERFORM pg_temp.mark('trace.lot_relation',$p$pg_temp.hit('LOT',source_lot_id) OR pg_temp.hit('LOT',target_lot_id) OR pg_temp.hit(source_event_type_code,source_event_id)$p$);
  PERFORM pg_temp.mark('trace.lot_external_identifier',$p$pg_temp.hit('LOT',lot_id)$p$);
  PERFORM pg_temp.mark('trace.lot_hold',$p$pg_temp.hit('LOT',lot_id)$p$);
  PERFORM pg_temp.mark('trace.lot_lifecycle_history',history);
  PERFORM pg_temp.mark('trace.lot_status_event',history);
  PERFORM pg_temp.mark('integration.tracking_transmission','work_order_id IS NOT NULL');
  PERFORM pg_temp.mark('integration.tracking_transmission_document',$p$pg_temp.hit('TRACKING_TRANSMISSION',tracking_transmission_id)$p$);
  PERFORM pg_temp.mark('integration.tracking_transmission_shortage',$p$pg_temp.hit('TRACKING_TRANSMISSION',tracking_transmission_id)$p$);
  PERFORM pg_temp.mark('integration.integration_message',ref || $p$ AND direction_code='OUTBOUND'$p$);
  PERFORM pg_temp.mark('integration.erp_outbound_row',$p$pg_temp.hit('INTEGRATION_MESSAGE',integration_message_id)$p$);
  PERFORM pg_temp.mark('integration.erp_day_document_line',$p$pg_temp.hit('INTEGRATION_MESSAGE',source_message_id)$p$);
  PERFORM pg_temp.mark('integration.erp_move_day_line',$p$pg_temp.hit('INVENTORY_TRANSACTION_LINE',inventory_transaction_line_id)$p$);
  PERFORM pg_temp.mark('integration.external_document_reference',ref);
  PERFORM pg_temp.mark('integration.record_provenance','pg_temp.hit(entity_type_code,entity_id)');
  PERFORM pg_temp.mark('app.approval_request',ref);
  PERFORM pg_temp.mark('app.approval_step',$p$pg_temp.hit('APPROVAL_REQUEST',approval_request_id)$p$);
  PERFORM pg_temp.mark('app.exception_case',ref);
  PERFORM pg_temp.mark('app.document_issue_log',ref || $p$ OR pg_temp.hit('LOT',lot_id)$p$);
  PERFORM pg_temp.mark('app.document_cancellation','pg_temp.hit(document_type_code,document_id)');
  PERFORM pg_temp.mark('app.notification_event','pg_temp.hit(aggregate_type_code,aggregate_id)');
  PERFORM pg_temp.mark('app.notification',$p$pg_temp.hit('NOTIFICATION_EVENT',notification_event_id)$p$);
  PERFORM pg_temp.mark('app.zalo_delivery',$p$pg_temp.hit('NOTIFICATION_EVENT',notification_event_id)$p$);
  PERFORM pg_temp.mark('app.attachment',ref);
  PERFORM pg_temp.mark('audit.audit_event',ref);
  CREATE TEMP TABLE response_ids AS
    SELECT lower(kind)||'_id' field,id::text value FROM targets UNION
    SELECT lower(left(kind,1))||substr(replace(initcap(replace(kind,'_',' ')),' ',''),2)||'Id',id::text FROM targets;
  CREATE INDEX ON response_ids(field,value);
  PERFORM pg_temp.mark('app.idempotency_record',$p$idempotency_key::text IN (SELECT k FROM keys_to_clear)
    OR EXISTS (SELECT FROM jsonb_path_query(response_body,'strict $.** ? (@.type() == "object")') obj
      CROSS JOIN LATERAL jsonb_each_text(obj) e JOIN response_ids d ON d.field=e.key AND d.value=e.value)$p$);
END $$;

-- 직접 등록은 posted_at이 완료 시각이다. 분할은 부모 initial_qty를 바꾸지 않는다.
UPDATE trace.lot l SET lifecycle_status_code=h.from_lifecycle_status_code, version_no=version_no+1
FROM (SELECT DISTINCT ON (lot_id) lot_id,from_lifecycle_status_code FROM trace.lot_lifecycle_history
      WHERE pg_temp.hit('LOT_LIFECYCLE_HISTORY',lot_lifecycle_history_id)
      ORDER BY lot_id,lot_lifecycle_history_id) h
WHERE l.lot_id=h.lot_id AND NOT pg_temp.hit('LOT',l.lot_id);
UPDATE trace.lot l SET status_code=h.previous_status_code, version_no=version_no+1
FROM (SELECT DISTINCT ON (lot_id) lot_id,previous_status_code FROM trace.lot_status_event
      WHERE pg_temp.hit('LOT_STATUS_EVENT',lot_status_event_id)
      ORDER BY lot_id,lot_status_event_id) h
WHERE l.lot_id=h.lot_id AND NOT pg_temp.hit('LOT',l.lot_id);
UPDATE trace.lot l SET completed_at=d.posted_at, version_no=l.version_no+1
FROM inventory.stock_direct_registration d JOIN affected USING(lot_id)
WHERE l.lot_id=d.lot_id AND d.status_code='POSTED' AND l.completed_at IS DISTINCT FROM d.posted_at;

ALTER TABLE production.work_order DISABLE TRIGGER trg_work_order_closed_immutable;
UPDATE production.work_order SET rework_source_nonconformance_id=NULL WHERE rework_source_nonconformance_id IS NOT NULL;
ALTER TABLE production.work_order ENABLE TRIGGER trg_work_order_closed_immutable;
ALTER TABLE inventory.inventory_transaction DISABLE TRIGGER trg_inventory_transaction_immutable;
ALTER TABLE inventory.inventory_transaction_line DISABLE TRIGGER trg_inventory_transaction_line_immutable;
DO $$
DECLARE s record; n bigint;
BEGIN
  -- 자동 투입과 생산창고 입고의 순환 참조를 풀고, 결재 요청은 참조 문서 뒤에 지운다.
  UPDATE logistics.goods_issue SET auto_consumption_id=NULL WHERE auto_consumption_id IS NOT NULL AND pg_temp.hit('GOODS_ISSUE',goods_issue_id);
  FOR s IN SELECT * FROM steps WHERE rel <> 'trace.lot'::regclass
    ORDER BY CASE WHEN rel IN ('app.approval_request'::regclass,'app.approval_step'::regclass) THEN -1 ELSE 0 END DESC,seq DESC LOOP
    EXECUTE format('DELETE FROM %s WHERE %s',s.rel,s.predicate);
    GET DIAGNOSTICS n = ROW_COUNT;
    IF n <> s.n THEN RAISE EXCEPTION '% 삭제 예상 %, 실제 %',s.rel,s.n,n; END IF;
  END LOOP;
END $$;
ALTER TABLE inventory.inventory_transaction_line ENABLE TRIGGER trg_inventory_transaction_line_immutable;
ALTER TABLE inventory.inventory_transaction ENABLE TRIGGER trg_inventory_transaction_immutable;

-- 출발과 도착의 부호를 따로 펼친다. NULL LOT·소유자는 잔량 유일 인덱스와 같은 방식으로 비교한다.
CREATE TEMP VIEW ledger AS
SELECT w.business_unit_id,w.plant_id,b.legal_entity_id,e.warehouse_id,e.location_id,l.item_id,
  coalesce(l.lot_id,0) lot_key,e.quality_status_code,e.inventory_status_code,l.ownership_type_code,
  coalesce(l.owner_partner_id,0) owner_key,l.uom_id,sum(e.delta) qty,max(t.occurred_at) last_at
FROM inventory.inventory_transaction_line l JOIN inventory.inventory_transaction t USING(inventory_transaction_id,business_date)
CROSS JOIN LATERAL (VALUES
  (from_warehouse_id,from_location_id,from_quality_status_code,from_inventory_status_code,-qty),
  (to_warehouse_id,to_location_id,to_quality_status_code,to_inventory_status_code,qty)
) e(warehouse_id,location_id,quality_status_code,inventory_status_code,delta)
JOIN mdm.warehouse w ON w.warehouse_id=e.warehouse_id JOIN mdm.business_unit b USING(business_unit_id)
GROUP BY 1,2,3,4,5,6,7,8,9,10,11,12;
CREATE TEMP VIEW comparison AS
SELECT inventory_balance_id,lot_key,on_hand_qty,qty,last_at FROM
 (SELECT *,coalesce(lot_id,0) lot_key,coalesce(owner_partner_id,0) owner_key FROM inventory.inventory_balance) x
FULL JOIN ledger USING(business_unit_id,plant_id,legal_entity_id,warehouse_id,location_id,item_id,
 lot_key,quality_status_code,inventory_status_code,ownership_type_code,owner_key,uom_id);

DO $$
BEGIN
  IF EXISTS (SELECT FROM inventory.inventory_reservation WHERE reserved_qty>released_qty+consumed_qty)
    OR EXISTS (SELECT FROM logistics.picking_line WHERE picked_qty>0) THEN
    RAISE EXCEPTION '남은 예약 또는 피킹이 있어 할당량을 초기화할 수 없습니다';
  END IF;
END $$;
UPDATE inventory.inventory_balance b SET on_hand_qty=c.qty, last_transaction_at=c.last_at,
  picked_qty=0,reserved_qty=0,version_no=b.version_no+1
FROM comparison c WHERE c.inventory_balance_id=b.inventory_balance_id AND c.qty IS NOT NULL
  AND (c.lot_key IN (SELECT lot_id FROM affected) OR b.picked_qty<>0 OR b.reserved_qty<>0);
DELETE FROM inventory.inventory_balance b USING comparison c WHERE c.inventory_balance_id=b.inventory_balance_id
  AND c.qty IS NULL AND (c.lot_key IN (SELECT lot_id FROM affected) OR pg_temp.hit('LOT',c.lot_key));
DELETE FROM trace.lot WHERE pg_temp.hit('LOT',lot_id);

SET CONSTRAINTS ALL IMMEDIATE;
DO $$
DECLARE s record; n bigint;
BEGIN
  FOR s IN SELECT * FROM counts WHERE rel <> 'inventory.inventory_balance'::regclass LOOP
    EXECUTE format('SELECT count(*) FROM %s',s.rel) INTO n;
    IF n <> s.expected THEN RAISE EXCEPTION '% 잔여 예상 %, 실제 %',s.rel,s.expected,n; END IF;
  END LOOP;
  IF EXISTS (SELECT FROM trace.lot WHERE pg_temp.hit('LOT',lot_id)) OR EXISTS
    (SELECT FROM inventory.inventory_transaction JOIN tx USING(inventory_transaction_id,business_date)) THEN
    RAISE EXCEPTION '삭제 대상 LOT 또는 거래가 남았습니다';
  END IF;
  IF EXISTS (SELECT FROM comparison WHERE coalesce(on_hand_qty,0) <> coalesce(qty,0)) THEN
    RAISE EXCEPTION '잔량과 잔여 거래 합 불일치';
  END IF;
  IF EXISTS (SELECT FROM inventory.inventory_balance WHERE on_hand_qty<0 OR available_qty<0) THEN
    RAISE EXCEPTION '음수 잔량';
  END IF;
END $$;
SELECT rel AS "삭제 대상", n AS "건수" FROM steps ORDER BY seq DESC;
\if :apply
COMMIT;
\else
ROLLBACK;
\endif
