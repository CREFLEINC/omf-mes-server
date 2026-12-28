\echo '== 통계 시작 시각 · DB 활동'
SELECT stats_reset, xact_commit, tup_returned, tup_fetched, blks_read, blks_hit, now() FROM pg_stat_database WHERE datname = current_database();
\echo '== 연동 기록 상태별'
SELECT direction_code, status_code, count(*), min(created_at)::date first, max(created_at)::date last FROM integration.integration_message GROUP BY 1,2 ORDER BY 3 DESC;
\echo '== 연동 기록 하루 증가'
SELECT created_at::date d, count(*) FROM integration.integration_message WHERE created_at > now() - interval '10 days' GROUP BY 1 ORDER BY 1;
