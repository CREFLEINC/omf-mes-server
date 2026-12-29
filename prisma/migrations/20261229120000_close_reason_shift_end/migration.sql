-- 마감 사유 「교대 종료」(사용자 결정 2026-12-29) — LOT 을 채우다 교대가 끝나 W/O 를 닫고 다음 교대가 이어 채우는 경우.
-- 배포는 migrate 만 돌아 seed.ts 와 같은 줄을 여기서도 넣는다.
INSERT INTO mdm.code_value (code_group_id, code, code_name, display_order, name_ko, name_vi)
SELECT cg.code_group_id, 'SHIFT_END', '교대 종료', 45, '교대 종료', 'Kết thúc ca'
  FROM mdm.code_group cg
 WHERE cg.group_code = 'WORK_ORDER_COMPLETION_VARIANCE_REASON'
ON CONFLICT (code_group_id, code) DO NOTHING;
