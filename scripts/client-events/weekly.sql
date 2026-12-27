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
