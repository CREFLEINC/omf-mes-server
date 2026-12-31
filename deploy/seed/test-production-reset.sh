#!/usr/bin/env bash
set -Eeuo pipefail
cd "$(dirname "$0")"
test -s reset-production.sql || { echo '초기화 SQL 없음' >&2; exit 1; }
db=omf_mes_reset_$$
pg() { docker exec -i omf-mes-postgres "$@"; }
sql() { pg psql -XqAt -U omf -d "$db" -v ON_ERROR_STOP=1 "$@"; }
pg createdb -U omf -T omf_mes "$db"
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
SQL
snapshot() {
  sql -c "SELECT count(*), (SELECT sum(on_hand_qty) FROM inventory.inventory_balance b)
          FROM planning.production_plan WHERE plan_no='RESET-2199'"
}
[[ $(sql -c "SELECT count(*) FROM inventory.inventory_transaction_line JOIN inventory.inventory_transaction USING(inventory_transaction_id,business_date) WHERE transaction_no='RESET-2199'") == 1 ]]
before=$(snapshot)
[[ $before == '1|'?* ]]
sql -v apply=false < reset-production.sql
[[ $(snapshot) == "$before" ]]
sql -v apply=true < reset-production.sql
[[ $(snapshot) == "0|$(sql -c "SELECT ${before#*|}::numeric + 1")" ]]
