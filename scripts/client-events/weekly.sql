-- 최근 7일의 화면 오류와 느린 요청. 개발팀이 DB 에서 바로 본다.
-- docker exec -i <db 컨테이너> psql -U <사용자> -d <DB> < scripts/client-events/weekly.sql

\echo '1. 앱 · 종류마다 건수'
SELECT app_code, kind_code, count(*) AS events,
       count(DISTINCT coalesce('t' || terminal_id, 'u' || app_user_id)) AS senders
  FROM app.client_event
 WHERE received_at > now() - interval '7 days'
 GROUP BY 1, 2 ORDER BY 3 DESC;

\echo '2. 느리거나 실패한 요청 20개 (경로의 번호는 {id} 로 묶음)'
SELECT kind_code, method, regexp_replace(path, '/\d+', '/{id}', 'g') AS path, count(*) AS events,
       round(percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms)) AS median_ms, max(duration_ms) AS max_ms
  FROM app.client_event
 WHERE received_at > now() - interval '7 days' AND kind_code <> 'SCREEN_ERROR'
 GROUP BY 1, 2, 3 ORDER BY 4 DESC LIMIT 20;

\echo '3. 화면 오류 20개'
SELECT app_code, regexp_replace(route, '/\d+', '/{id}', 'g') AS route, message, count(*) AS events,
       max(app_version) AS version, max(received_at) AS last_received
  FROM app.client_event
 WHERE received_at > now() - interval '7 days' AND kind_code = 'SCREEN_ERROR'
 GROUP BY 1, 2, 3 ORDER BY 4 DESC LIMIT 20;

\echo '4. 7일 동안 많이 자란 표 15개 (색인 포함 · 줄 수는 어림값)'
WITH latest AS (
  SELECT * FROM app.table_size_daily WHERE measured_at = (SELECT max(measured_at) FROM app.table_size_daily)
), before AS (
  SELECT * FROM app.table_size_daily
   WHERE measured_at = (SELECT min(measured_at) FROM app.table_size_daily WHERE measured_at > now() - interval '8 days')
)
SELECT l.table_name, pg_size_pretty(l.total_bytes) AS size, pg_size_pretty(l.total_bytes - coalesce(b.total_bytes, 0)) AS grown,
       l.live_rows, l.live_rows - coalesce(b.live_rows, 0) AS rows_added, l.dead_rows
  FROM latest l LEFT JOIN before b USING (table_name)
 ORDER BY l.total_bytes - coalesce(b.total_bytes, 0) DESC, l.total_bytes DESC LIMIT 15;
