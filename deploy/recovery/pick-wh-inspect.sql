-- 읽기만. POP 단말 설정 확인 (2026-12-23)
\echo '== 1. POP 단말 전체'
SELECT t.terminal_id, t.terminal_code, t.plant_id, w.warehouse_code, w.warehouse_name, e.equipment_code, t.is_any_process, t.status_code, t.is_active, t.registration_confirmed_at
  FROM mdm.terminal t LEFT JOIN mdm.warehouse w ON w.warehouse_id=t.warehouse_id LEFT JOIN mdm.equipment e ON e.equipment_id=t.equipment_id
 WHERE t.terminal_type_code='POP' ORDER BY t.terminal_id;
\echo '== 2. POP-002 공정'
SELECT p.process_code, p.process_name, tp.can_print_label, tp.can_start_work, tp.can_input_material, tp.can_input_result
  FROM mdm.terminal_process tp JOIN mdm.terminal t ON t.terminal_id=tp.terminal_id JOIN mdm.process p ON p.process_id=tp.process_id
 WHERE t.terminal_code='POP-002' ORDER BY 1;
