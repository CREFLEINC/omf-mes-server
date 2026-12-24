\pset pager off
\echo == 지금 시각
SELECT now() AT TIME ZONE 'Asia/Seoul' AS now_kst;
\echo == W/O 52(조립 야간) 투입 기록
SELECT mc.material_consumption_id, mc.occurred_at AT TIME ZONE 'Asia/Seoul' AS at_kst, i.item_code, l.lot_no, mc.input_qty, mc.status_code, mc.input_path_code
FROM production.material_consumption mc JOIN trace.lot l ON l.lot_id = mc.lot_id JOIN mdm.item i ON i.item_id = mc.item_id
WHERE mc.work_order_id = 52 ORDER BY 1 DESC LIMIT 20;
