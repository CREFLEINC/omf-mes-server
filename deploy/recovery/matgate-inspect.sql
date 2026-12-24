\pset pager off
SELECT t.terminal_id, t.terminal_code, t.terminal_type_code AS type, t.status_code, t.is_active, w.warehouse_code, w.warehouse_type_code AS wh_type, t.is_any_process,
       t.registration_confirmed_at AT TIME ZONE 'Asia/Seoul' AS confirmed_kst, t.updated_at AT TIME ZONE 'Asia/Seoul' AS updated_kst
FROM mdm.terminal t LEFT JOIN mdm.warehouse w ON w.warehouse_id = t.warehouse_id
ORDER BY t.terminal_type_code, t.terminal_id;
