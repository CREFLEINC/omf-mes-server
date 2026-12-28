\echo '== 색인 사용 (integration_message · bom_component · item · worker · lot_lifecycle_history)'
SELECT relname, indexrelname, idx_scan, idx_tup_read FROM pg_stat_user_indexes
 WHERE relname IN ('integration_message','bom_component','item','worker','lot_lifecycle_history','goods_issue_line','document_issue_log') ORDER BY relname, idx_scan DESC;
\echo '== A 막힌 묶음'
EXPLAIN SELECT 1 FROM integration.integration_message p WHERE p.target_type_code = 'ERP_DAY_DOCUMENT' AND p.sent_at IS NULL AND (p.status_code = 'PROCESSING' OR (p.status_code = 'PENDING' AND p.available_at > now()));
\echo '== B 잠금 회수'
EXPLAIN SELECT 1 FROM integration.integration_message WHERE direction_code = 'OUTBOUND' AND interface_code IN ('A','B','C') AND status_code = 'PROCESSING' AND locked_by IS NOT NULL AND locked_at < now();
\echo '== C 대기 잡기(단순화)'
EXPLAIN SELECT im.integration_message_id FROM integration.integration_message im WHERE im.direction_code = 'OUTBOUND' AND im.status_code = 'PENDING' AND im.available_at <= now() ORDER BY im.available_at, im.integration_message_id LIMIT 20;
\echo '== D 상태별 count (관리웹 목록 등)'
EXPLAIN SELECT count(*) FROM integration.integration_message WHERE direction_code = 'INBOUND';
