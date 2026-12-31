#!/usr/bin/env bash
set -Eeuo pipefail
cd "$(dirname "$0")"
test -s reset-production.sql || { echo '초기화 SQL 없음' >&2; exit 1; }
db=omf_mes_reset_$$
pg() { docker exec -i omf-mes-postgres "$@"; }
sql() { pg psql -XqAt -U omf -d "$db" -v ON_ERROR_STOP=1 "$@"; }
pg createdb -U omf -T "${RESET_TEST_TEMPLATE:-omf_mes}" "$db"
trap 'pg dropdb -U omf "$db"' EXIT
if denied=$(sql -v apply=false < reset-production.sql 2>&1); then exit 1; fi
[[ $denied == *'허용된 테스트 DB가 아닙니다'* ]]
sql <<'SQL'
SELECT format('ALTER DATABASE %I SET omf.reset_test = %L',current_database(),
              format('2199:%s:%s',system_identifier,current_database())) FROM pg_control_system() \gexec
SQL
for seed in mes-initial-data mes-scenario-plan-wo-01 mes-scenario-pick-wip-01; do
  sql -v apply=true < "$seed.sql"
done
sql <<'SQL'
INSERT INTO planning.production_plan
(production_order_id,plan_no,plan_date,planned_qty,uom_id,bom_id,routing_id,status_code)
SELECT production_order_id,'RESET-2199',current_date,order_qty,o.uom_id,bom_id,routing_id,'DRAFT'
FROM planning.production_order o JOIN planning.bom b ON b.parent_item_id=o.item_id AND b.is_default
JOIN planning.routing r ON r.item_id=o.item_id AND r.is_default
WHERE production_order_no='PO-ERP-PLANWO-01';
INSERT INTO production.work_order
(work_order_no,production_plan_id,routing_operation_id,item_id,order_qty,uom_id,status_code)
SELECT 'WO-RESET-2199',p.production_plan_id,r.routing_operation_id,o.item_id,p.planned_qty,p.uom_id,'PLANNED'
FROM planning.production_plan p JOIN planning.production_order o USING(production_order_id)
JOIN planning.routing_operation r ON r.routing_id=p.routing_id WHERE p.plan_no='RESET-2199'
ORDER BY r.operation_seq LIMIT 1;
INSERT INTO inventory.inventory_transaction
(business_date,transaction_no,transaction_type_code,plant_id,occurred_at,source_document_type_code,source_document_id,status_code,idempotency_key)
SELECT current_date,'RESET-2199','IN_PROCESS_INPUT',plant_id,now(),'WORK_ORDER',work_order_id,'POSTED','RESET-2199'
FROM production.work_order CROSS JOIN (SELECT plant_id FROM planning.production_order WHERE production_order_no='PO-ERP-PLANWO-01') o
WHERE work_order_no='WO-RESET-2199';
INSERT INTO inventory.inventory_transaction_line
(inventory_transaction_id,business_date,line_no,item_id,lot_id,qty,uom_id,from_warehouse_id,from_location_id,
 from_quality_status_code,from_inventory_status_code,ownership_type_code,owner_partner_id,from_qty_after_transaction)
SELECT t.inventory_transaction_id,t.business_date,1,b.item_id,b.lot_id,1,b.uom_id,b.warehouse_id,b.location_id,
 b.quality_status_code,b.inventory_status_code,b.ownership_type_code,b.owner_partner_id,b.on_hand_qty-1
FROM inventory.inventory_transaction t CROSS JOIN inventory.inventory_balance b
WHERE t.transaction_no='RESET-2199' AND b.available_qty>1 AND b.lot_id IS NOT NULL ORDER BY b.inventory_balance_id LIMIT 1;
UPDATE inventory.inventory_balance SET on_hand_qty=on_hand_qty-1 WHERE inventory_balance_id=
 (SELECT min(inventory_balance_id) FROM inventory.inventory_balance WHERE available_qty>1 AND lot_id IS NOT NULL);

-- 작업지시 없이 전기된 자동 보충 요청. 예약은 모두 소진됐지만 피킹 수량은 남아 있다.
SELECT item_id,lot_id,uom_id,warehouse_id,location_id FROM inventory.inventory_balance
WHERE available_qty>1 AND lot_id IS NOT NULL AND location_id IS NOT NULL
ORDER BY inventory_balance_id LIMIT 1 \gset
SELECT warehouse_id AS dest_wh,location_id AS dest_loc FROM mdm.location
WHERE warehouse_id<>:warehouse_id ORDER BY location_id LIMIT 1 \gset
INSERT INTO logistics.replenishment_run (warehouse_id,run_date,status_code,checked_item_count,created_request_count)
VALUES (:dest_wh,DATE '2199-01-01','DONE',1,1) RETURNING replenishment_run_id AS run_id \gset
INSERT INTO logistics.material_issue_request
(issue_request_no,request_type_code,replenishment_origin_code,replenishment_run_id,source_warehouse_id,destination_location_id,status_code)
VALUES ('RESET-2206','REPLENISHMENT','AUTO',:run_id,:warehouse_id,:dest_loc,'POSTED')
RETURNING material_issue_request_id AS request_id \gset
INSERT INTO logistics.replenishment_run_line (replenishment_run_id,item_id,result_code,usable_qty,requested_qty,material_issue_request_id)
VALUES (:run_id,:item_id,'CREATED',0,1,:request_id);
INSERT INTO logistics.material_issue_request_line (material_issue_request_id,line_no,item_id,requested_qty,issued_qty,uom_id)
VALUES (:request_id,1,:item_id,1,1,:uom_id) RETURNING material_issue_request_line_id AS request_line_id \gset
INSERT INTO logistics.picking_order
(picking_order_no,picking_type_code,source_document_type_code,source_document_id,warehouse_id,status_code)
VALUES ('RESET-2206','PRODUCTION','MATERIAL_ISSUE_REQUEST',:request_id,:warehouse_id,'COMPLETED')
RETURNING picking_order_id AS pick_id \gset
INSERT INTO inventory.inventory_reservation
(reservation_no,reservation_type_code,source_document_type_code,source_document_id,item_id,lot_id,warehouse_id,location_id,
 reserved_qty,consumed_qty,uom_id,status_code)
VALUES ('RESET-2206','PICKING','PICKING_ORDER',:pick_id,:item_id,:lot_id,:warehouse_id,:location_id,1,1,:uom_id,'CONSUMED')
RETURNING inventory_reservation_id AS reservation_id \gset
INSERT INTO logistics.picking_line
(picking_order_id,line_no,item_id,lot_id,location_id,planned_qty,picked_qty,uom_id,inventory_reservation_id,status_code,material_issue_request_line_id)
VALUES (:pick_id,1,:item_id,:lot_id,:location_id,1,1,:uom_id,:reservation_id,'PICKED',:request_line_id)
RETURNING picking_line_id AS pick_line_id \gset
INSERT INTO logistics.goods_issue
(goods_issue_no,issue_type_code,source_document_type_code,source_document_id,source_warehouse_id,destination_type_code,destination_id,issued_at,status_code)
VALUES ('RESET-2206','PRODUCTION','MATERIAL_ISSUE_REQUEST',:request_id,:warehouse_id,'LOCATION',:dest_loc,now(),'POSTED')
RETURNING goods_issue_id AS issue_id \gset
INSERT INTO logistics.goods_issue_line (goods_issue_id,line_no,picking_line_id,item_id,lot_id,issue_qty,uom_id,source_location_id)
VALUES (:issue_id,1,:pick_line_id,:item_id,:lot_id,1,:uom_id,:location_id);
SQL
replenishment_snapshot() {
  sql -c "SELECT
    (SELECT count(*) FROM logistics.material_issue_request WHERE issue_request_no='RESET-2206'),
    (SELECT count(*) FROM logistics.picking_order WHERE picking_order_no='RESET-2206'),
    (SELECT count(*) FROM inventory.inventory_reservation WHERE reservation_no='RESET-2206'),
    (SELECT count(*) FROM logistics.goods_issue WHERE goods_issue_no='RESET-2206'),
    (SELECT count(*) FROM logistics.replenishment_run WHERE run_date=DATE '2199-01-01'),
    (SELECT count(*) FROM logistics.replenishment_run_line JOIN logistics.replenishment_run USING(replenishment_run_id)
      WHERE run_date=DATE '2199-01-01')"
}
snapshot() {
  sql -c "SELECT count(*), (SELECT sum(on_hand_qty) FROM inventory.inventory_balance b)
          FROM planning.production_plan WHERE plan_no='RESET-2199'"
}
[[ $(sql -c "SELECT count(*) FROM inventory.inventory_transaction_line JOIN inventory.inventory_transaction USING(inventory_transaction_id,business_date) WHERE transaction_no='RESET-2199'") == 1 ]]
before=$(snapshot)
[[ $before == '1|'?* ]]
sql -v apply=false < reset-production.sql
[[ $(snapshot) == "$before" ]]
[[ $(replenishment_snapshot) == '1|1|1|1|1|1' ]]
sql -v apply=true < reset-production.sql
[[ $(replenishment_snapshot) == '0|0|0|0|1|0' ]]
[[ $(snapshot) == "0|$(sql -c "SELECT ${before#*|}::numeric + 1")" ]]

# 기존 투입 시험이 끝난 뒤 별도로 분할 부모의 잔량을 기록한다.
parent=$(sql -c "SELECT inventory_balance_id FROM inventory.inventory_balance
  WHERE available_qty>1 AND lot_id IS NOT NULL ORDER BY inventory_balance_id DESC LIMIT 1")
[[ $parent =~ ^[0-9]+$ ]]
parent_qty() {
  sql -c "SELECT on_hand_qty FROM inventory.inventory_balance WHERE inventory_balance_id=$parent"
}
original=$(parent_qty)
seed_touching() {
  sql -v mixed="$1" -v parent="$parent" <<'SQL'
CREATE TEMP TABLE material AS SELECT * FROM inventory.inventory_balance WHERE inventory_balance_id=:parent;
INSERT INTO trace.lot
(lot_no,item_id,lot_type_code,plant_id,initial_qty,uom_id,source_type_code,source_id,status_code,parent_lot_id)
SELECT name,l.item_id,l.lot_type_code,l.plant_id,1,l.uom_id,src,2205,l.status_code,
       CASE WHEN src='GOODS_ISSUE_SPLIT' THEN l.lot_id END
FROM material m JOIN trace.lot l USING(lot_id)
CROSS JOIN (VALUES ('RESET-2205-WO','WORK_ORDER'),('RESET-2205-SPLIT','GOODS_ISSUE_SPLIT')) v(name,src);

INSERT INTO inventory.inventory_transaction
(business_date,transaction_no,transaction_type_code,plant_id,occurred_at,source_document_type_code,source_document_id,status_code,idempotency_key)
SELECT current_date,'RESET-2205-'||kind,kind,plant_id,now(),kind,
       (SELECT coalesce(max(goods_issue_id),0)+1 FROM logistics.goods_issue),'POSTED','RESET-2205-'||kind
FROM material CROSS JOIN (VALUES ('GOODS_RECEIPT'),('STOCK_TRANSFER'),('GOODS_ISSUE')) v(kind);

-- 문서 없는 출고의 두 줄은 부모 차감과 분할 LOT 입고를 나타낸다.
INSERT INTO inventory.inventory_transaction_line
(inventory_transaction_id,business_date,line_no,item_id,lot_id,qty,uom_id,ownership_type_code,owner_partner_id,
 from_warehouse_id,from_location_id,from_quality_status_code,from_inventory_status_code,from_qty_after_transaction,
 to_warehouse_id,to_location_id,to_quality_status_code,to_inventory_status_code,to_qty_after_transaction)
SELECT t.inventory_transaction_id,t.business_date,v.n,m.item_id,coalesce(l.lot_id,m.lot_id),1,m.uom_id,m.ownership_type_code,m.owner_partner_id,
 CASE WHEN outgoing THEN m.warehouse_id END,CASE WHEN outgoing THEN m.location_id END,
 CASE WHEN outgoing THEN m.quality_status_code END,CASE WHEN outgoing THEN m.inventory_status_code END,
 CASE WHEN outgoing THEN CASE WHEN v.name IS NULL THEN m.on_hand_qty-1 ELSE 0 END END,
 CASE WHEN NOT outgoing THEN m.warehouse_id END,CASE WHEN NOT outgoing THEN m.location_id END,
 CASE WHEN NOT outgoing THEN m.quality_status_code END,CASE WHEN NOT outgoing THEN m.inventory_status_code END,
 CASE WHEN NOT outgoing THEN 1 END
FROM material m CROSS JOIN (VALUES
 ('GOODS_RECEIPT',1,'RESET-2205-WO',false),('STOCK_TRANSFER',1,'RESET-2205-WO',true),
 ('GOODS_ISSUE',1,NULL,true),('GOODS_ISSUE',2,'RESET-2205-SPLIT',false)
) v(kind,n,name,outgoing)
JOIN inventory.inventory_transaction t ON t.transaction_no='RESET-2205-'||kind
LEFT JOIN trace.lot l ON l.lot_no=v.name;
\if :mixed
INSERT INTO inventory.inventory_transaction_line
(inventory_transaction_id,business_date,line_no,item_id,lot_id,qty,uom_id,ownership_type_code,owner_partner_id,
 to_warehouse_id,to_location_id,to_quality_status_code,to_inventory_status_code,to_qty_after_transaction)
SELECT t.inventory_transaction_id,t.business_date,2,m.item_id,m.lot_id,1,m.uom_id,m.ownership_type_code,m.owner_partner_id,
 m.warehouse_id,m.location_id,m.quality_status_code,m.inventory_status_code,m.on_hand_qty+1
FROM material m CROSS JOIN inventory.inventory_transaction t WHERE t.transaction_no='RESET-2205-GOODS_RECEIPT';
\endif
UPDATE inventory.inventory_balance SET on_hand_qty=on_hand_qty-1 WHERE inventory_balance_id=:parent;
SQL
}
tx_count() {
  sql -c "SELECT count(*) FROM inventory.inventory_transaction WHERE transaction_no LIKE 'RESET-2205-%'"
}
seed_touching false
[[ $(tx_count) == 3 && $(parent_qty) != "$original" ]]
sql -v apply=false < reset-production.sql
[[ $(tx_count) == 3 ]]
sql -v apply=true < reset-production.sql
[[ $(tx_count) == 0 && $(parent_qty) == "$original" ]]
[[ $(sql -c "SELECT count(*) FROM trace.lot WHERE lot_no LIKE 'RESET-2205-%'") == 0 ]]

seed_touching true
if mixed=$(sql -v apply=true < reset-production.sql 2>&1); then exit 1; fi
[[ $mixed == *'혼합 거래'*'RESET-2205-GOODS_RECEIPT'* ]]
[[ $(tx_count) == 3 ]]
