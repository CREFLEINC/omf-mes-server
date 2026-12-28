\echo '== 확장'
SELECT extname, extversion FROM pg_extension ORDER BY 1;
\echo '== DB 크기'
SELECT pg_size_pretty(pg_database_size(current_database())) db;
\echo '== 표 크기 기록 날짜'
SELECT measured_at::date d, count(*) tables, pg_size_pretty(sum(total_bytes)) total FROM app.table_size_daily GROUP BY 1 ORDER BY 1;
\echo '== 지금 큰 표 25 (줄 수 · 죽은 줄)'
SELECT schemaname||'.'||relname t, n_live_tup live, n_dead_tup dead, pg_size_pretty(pg_total_relation_size(relid)) size,
       seq_scan, seq_tup_read, idx_scan
  FROM pg_stat_user_tables ORDER BY pg_total_relation_size(relid) DESC LIMIT 25;
\echo '== 통째 읽기가 많은 표 20 (읽은 줄 수 기준)'
SELECT schemaname||'.'||relname t, n_live_tup live, seq_scan, seq_tup_read, idx_scan,
       CASE WHEN seq_scan>0 THEN seq_tup_read/seq_scan END avg_rows_per_seq
  FROM pg_stat_user_tables ORDER BY seq_tup_read DESC LIMIT 20;
