\echo '== DB 전체 크기'
SELECT current_database() AS db, pg_size_pretty(pg_database_size(current_database())) AS size;
\echo '== 스키마별 테이블 수 · 행 수(추정) · 크기'
SELECT schemaname, count(*) AS tables, sum(n_live_tup) AS rows_est,
       pg_size_pretty(sum(pg_total_relation_size(relid))) AS size
  FROM pg_stat_user_tables GROUP BY 1 ORDER BY sum(pg_total_relation_size(relid)) DESC;
\echo '== 행 수 많은 테이블 상위 25(추정)'
SELECT schemaname || '.' || relname AS tbl, n_live_tup AS rows_est, pg_size_pretty(pg_total_relation_size(relid)) AS size
  FROM pg_stat_user_tables ORDER BY n_live_tup DESC LIMIT 25;
\echo '== 주요 업무 데이터 정확한 건수'
SELECT 'W/O' k, count(*) FROM production.work_order
UNION ALL SELECT '생산 실적', count(*) FROM production.production_result
UNION ALL SELECT 'LOT', count(*) FROM trace.lot
UNION ALL SELECT '재고 잔량 줄', count(*) FROM inventory.inventory_balance
UNION ALL SELECT '출고 요청', count(*) FROM logistics.material_issue_request
UNION ALL SELECT '품목', count(*) FROM mdm.item
UNION ALL SELECT '라벨 발행 기록', count(*) FROM app.document_issue_log;
