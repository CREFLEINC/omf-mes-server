-- 재작업에서 못 고친 수량을 떼어 낸 불량 LOT 의 원천(사용자 결정 2026-12-17). source_id 는 생산 실적이다.
-- 배포는 migrate 만 돌아 seed 와 같은 값을 여기서도 넣는다.
INSERT INTO mdm.code_value (code_group_id, code, code_name, display_order, name_ko, name_vi)
SELECT cg.code_group_id, 'REWORK_SPLIT', '재작업 불량 분리', 90, '재작업 불량 분리', 'Tách hàng lỗi khi làm lại'
  FROM mdm.code_group cg WHERE cg.group_code = 'LOT_SOURCE_TYPE'
ON CONFLICT (code_group_id, code) DO NOTHING;
