\set ON_ERROR_STOP on
SELECT source_type_code, status_code, lifecycle_status_code, count(*), count(inbound_lot_id) with_inbound FROM trace.lot GROUP BY 1,2,3 ORDER BY 1,2,3;
SELECT inventory_status_code, quality_status_code, count(*), sum(on_hand_qty) on_hand, sum(reserved_qty) reserved, sum(picked_qty) picked, sum(blocked_qty) blocked, sum(available_qty) avail,
       count(*) FILTER (WHERE available_qty <> on_hand_qty - reserved_qty - picked_qty - blocked_qty) avail_formula_mismatch
  FROM inventory.inventory_balance WHERE on_hand_qty <> 0 OR reserved_qty <> 0 OR picked_qty <> 0 GROUP BY 1,2 ORDER BY 1,2;
SELECT count(*) inbound_lot FROM trace.inbound_lot; SELECT count(*) inbound_lot_event FROM trace.inbound_lot_event;
SELECT transaction_type_code, source_document_type_code, count(*) FROM inventory.inventory_transaction GROUP BY 1,2 ORDER BY 1,2;
SELECT count(*) lot_hold FROM trace.lot_hold; SELECT count(*) audit FROM audit.audit_event; SELECT count(*) idem FROM app.idempotency_record; SELECT count(*) notif FROM app.notification; SELECT count(*) exc FROM app.exception_case; SELECT count(*) doclog FROM app.document_issue_log;
SELECT count(*) integ_msg FROM integration.integration_message; SELECT count(*) ext_ref FROM integration.external_document_reference;
