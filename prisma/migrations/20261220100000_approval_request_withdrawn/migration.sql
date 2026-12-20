-- 결재 요청 상태에 「회수」를 더한다 — 입하·입고·출고의 취소 요청을 거두면 이 값이 된다(사용자 결정 2026-12-20).
INSERT INTO mdm.code_value (code_group_id, code, code_name, display_order, name_ko, name_vi)
SELECT code_group_id, 'WITHDRAWN', '회수', 40, '회수', 'Đã rút lại'
  FROM mdm.code_group WHERE group_code = 'APPROVAL_REQUEST_STATUS'
ON CONFLICT (code_group_id, code) DO NOTHING;
