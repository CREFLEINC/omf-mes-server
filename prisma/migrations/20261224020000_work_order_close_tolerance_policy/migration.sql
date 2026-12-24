-- 운영 정책 코드 「W/O 마감 허용 범위(%)」(WORK_ORDER_CLOSE_TOLERANCE_PCT · 공장 범위 · 숫자 칸 · 0~50). 사용자 결정 2026-12-24.
-- 양품이 지시수량 ± % 안이면 정상 마감이다. 정책이 없으면 0(지금과 같다). 기본값 행은 넣지 않는다.
-- ⭐ 시드가 아니라 마이그인 이유 — 배포는 migrate deploy 만 돌고 시드를 안 돌린다(20261116120000 선례).
INSERT INTO mdm.code_value (code_group_id, code, code_name, display_order, name_ko, name_vi)
SELECT cg.code_group_id, 'WORK_ORDER_CLOSE_TOLERANCE_PCT', 'W/O 마감 허용 범위(%)', 210,
       'W/O 마감 허용 범위(%)', 'Phạm vi cho phép khi chốt W/O (%)'
  FROM mdm.code_group cg
 WHERE cg.group_code = 'OPERATION_POLICY'
ON CONFLICT (code_group_id, code) DO NOTHING;
