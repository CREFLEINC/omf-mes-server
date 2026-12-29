-- 입하 LOT 이력 코드 「P/O 없는 수량 확인」(client#3172 · 사용자 결정 2026-12-29).
INSERT INTO mdm.code_value (code_group_id, code, code_name, display_order, name_ko, name_vi)
SELECT cg.code_group_id, 'UNALLOCATED_CONFIRMED', 'P/O 없는 수량 확인', 140, 'P/O 없는 수량 확인', 'Xác nhận số lượng không có P/O'
  FROM mdm.code_group cg
 WHERE cg.group_code = 'INBOUND_LOT_EVENT_TYPE'
ON CONFLICT (code_group_id, code) DO NOTHING;
