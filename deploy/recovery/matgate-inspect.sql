\echo '== 오늘 투입 기록'
SELECT mc.consumption_no, wo.work_order_no, i.item_code, l.lot_no, mc.input_qty, mc.status_code, mc.consumption_type_code,
       mc.recorded_at AT TIME ZONE 'Asia/Seoul' AS kst, mc.terminal_id
  FROM production.material_consumption mc
  JOIN production.work_order wo ON wo.work_order_id = mc.work_order_id
  JOIN mdm.item i ON i.item_id = mc.item_id JOIN trace.lot l ON l.lot_id = mc.lot_id
 WHERE mc.recorded_at >= TIMESTAMPTZ '2026-12-28 09:00+09' ORDER BY mc.recorded_at;
\echo '== 오늘 W/O 상태'
SELECT work_order_no, status_code, updated_at AT TIME ZONE 'Asia/Seoul' kst FROM production.work_order
 WHERE work_order_no LIKE 'WO-20261228-%' ORDER BY 1;
\echo '== 지금 오래 도는 쿼리'
SELECT now() - query_start AS running, state, left(query, 120) q FROM pg_stat_activity
 WHERE state <> 'idle' AND pid <> pg_backend_pid() ORDER BY 1 DESC LIMIT 10;
