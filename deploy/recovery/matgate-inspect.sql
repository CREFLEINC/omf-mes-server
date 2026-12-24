\pset pager off
SELECT created_at AT TIME ZONE 'Asia/Seoul' AS at_kst, status, response_status, left(response_body::text, 600) AS body
FROM app.idempotency_record WHERE created_at >= '2026-12-24 09:11:00+00' AND (response_status IS NULL OR response_status >= 400 OR response_body::text ILIKE '%goods%')
ORDER BY created_at;
