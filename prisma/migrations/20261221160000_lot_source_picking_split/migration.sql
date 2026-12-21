-- 피킹 확인 때 떼어 낸 소포장 LOT 의 원천(사용자 결정 2026-12-21). source_id 는 그 소포장을 집은 피킹 라인이다.
-- 배포는 migrate 만 돌아 seed 와 같은 값을 여기서도 넣는다.
INSERT INTO mdm.code_value (code_group_id, code, code_name, display_order, name_ko, name_vi)
SELECT cg.code_group_id, 'PICKING_SPLIT', '피킹 소포장', 100, '피킹 소포장', 'Gói nhỏ tách khi lấy hàng'
  FROM mdm.code_group cg WHERE cg.group_code = 'LOT_SOURCE_TYPE'
ON CONFLICT (code_group_id, code) DO NOTHING;
