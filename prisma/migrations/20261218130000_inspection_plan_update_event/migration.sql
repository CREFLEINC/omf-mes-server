-- 대기 의뢰의 검사 기준 변경 이력. 기존 검사·측정값은 바꾸지 않는다.
INSERT INTO mdm.code_value (code_group_id, code, code_name, display_order, name_ko, name_vi)
SELECT code_group_id, 'PLAN_VERSION_UPDATED', '검사 기준 최신판 적용', 150,
       '검사 기준 최신판 적용', 'Áp dụng tiêu chuẩn mới'
  FROM mdm.code_group WHERE group_code = 'INSPECTION_REQUEST_EVENT_TYPE'
ON CONFLICT (code_group_id, code) DO NOTHING;
