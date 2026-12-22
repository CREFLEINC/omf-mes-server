\set ON_ERROR_STOP on
CREATE TEMP TABLE tgt(t regclass);
INSERT INTO tgt SELECT x::regclass FROM unnest(ARRAY['logistics.asn','logistics.asn_line','logistics.goods_issue','logistics.goods_issue_line','logistics.goods_issue_spare_line','logistics.goods_receipt','logistics.goods_receipt_line','logistics.in_transit_resolution','logistics.inbound_receipt','logistics.inbound_receipt_line','logistics.inbound_receipt_po_allocation','logistics.inbound_variance','logistics.material_issue_request','logistics.material_issue_request_line','logistics.picking_line','logistics.picking_order','logistics.purchase_order','logistics.purchase_order_line','logistics.putaway_task','logistics.recycle_entry','logistics.replenishment_run','logistics.replenishment_run_line','logistics.sales_order','logistics.sales_order_line','logistics.shipment','logistics.shipment_line','logistics.shipment_lot_allocation','logistics.shipment_request','logistics.shipment_request_line','logistics.shipment_request_lot','logistics.shopfloor_receipt','logistics.shopfloor_receipt_line','logistics.stock_transfer','logistics.stock_transfer_line','logistics.subcontract_issue','logistics.subcontract_order','logistics.subcontract_receipt','logistics.subcontract_reconciliation','planning.production_order','planning.production_order_change_field','planning.production_plan','production.material_consumption','production.material_loss','production.material_purge','production.material_return','production.material_return_line','production.material_usage_allocation','production.operation_handover','production.operation_handover_line','production.precheck_decision','production.production_order_acknowledgement','production.production_result','production.production_result_lot_allocation','production.production_result_worker_allocation','production.repair_execution','production.wip_lot_adjustment','production.work_order','production.work_order_close_adjustment','production.work_order_dependency','production.work_order_final_close','production.work_order_resource_assignment','production.work_order_transfer_plan','production.work_session','production.work_session_event','production.work_session_worker','quality.concession','quality.defect_record','quality.disposition_decision','quality.inspection_request','quality.inspection_request_event','quality.inspection_request_manual','quality.inspection_result','quality.inspection_result_lot','quality.inspection_measurement','quality.inspection_sheet','quality.inspection_sheet_event','quality.inspection_sheet_item_result','quality.inspection_sheet_ng','quality.inspection_sheet_step_result','quality.inspection_xrf_reading','quality.inspection_xrf_value','quality.nonconformance','quality.nonconformance_lot','quality.oqc_serial_result','quality.repair_result','quality.sorting_result','inventory.inventory_reservation','trace.material_lot_po_plan','trace.product_lot_split','integration.erp_move_day','integration.erp_move_day_line','integration.erp_outbound_row','integration.tracking_transmission','integration.tracking_transmission_document','integration.tracking_transmission_shortage']) x;
DO $$ DECLARE r record; n bigint; BEGIN
  FOR r IN SELECT t FROM tgt ORDER BY t::text LOOP
    EXECUTE format('SELECT count(*) FROM %s', r.t) INTO n;
    IF n > 0 THEN RAISE NOTICE 'COUNT % = %', r.t, n; END IF;
  END LOOP;
  FOR r IN SELECT c.conrelid::regclass AS src, a.attname AS col, c.confrelid::regclass AS dst
             FROM pg_constraint c JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=c.conkey[1]
            WHERE c.contype='f' AND c.confrelid IN (SELECT t FROM tgt) AND c.conrelid NOT IN (SELECT t FROM tgt) LOOP
    EXECUTE format('SELECT count(*) FROM %s WHERE %I IS NOT NULL', r.src, r.col) INTO n;
    IF n > 0 THEN RAISE NOTICE 'KEPT-REF %.% -> % : %', r.src, r.col, r.dst, n; END IF;
  END LOOP;
END $$;
SELECT 'lot' t, count(*) FROM trace.lot UNION ALL SELECT 'inventory_balance', count(*) FROM inventory.inventory_balance
UNION ALL SELECT 'inventory_transaction', count(*) FROM inventory.inventory_transaction
UNION ALL SELECT 'approval_request', count(*) FROM app.approval_request
UNION ALL SELECT 'document_cancellation', count(*) FROM app.document_cancellation
UNION ALL SELECT 'stock_direct_registration', count(*) FROM inventory.stock_direct_registration
UNION ALL SELECT 'inventory_adjustment', count(*) FROM inventory.inventory_adjustment
UNION ALL SELECT 'inventory_count', count(*) FROM inventory.inventory_count;
SELECT column_name FROM information_schema.columns WHERE table_schema='inventory' AND table_name='inventory_transaction' ORDER BY ordinal_position;
SELECT column_name FROM information_schema.columns WHERE table_schema='trace' AND table_name='lot' AND (column_name LIKE '%source%' OR column_name LIKE '%order%' OR column_name LIKE '%receipt%') ;
SELECT column_name FROM information_schema.columns WHERE table_schema='inventory' AND table_name='inventory_balance' ORDER BY ordinal_position;
