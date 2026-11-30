-- 피처 017(omf-all-around#363) — 운영 정책 코드 「자동 최종 마감 일수」(WORK_ORDER_AUTO_FINALIZE_DAYS · 공장 범위 · 숫자 칸).
-- POP 마감일(공장 현지) + n 일이 지난 다음 날 자동 최종 마감한다. 정책이 없으면 2, 0 = 끔(FR-022). 기본값 행은 넣지 않는다.
-- ⭐ 시드가 아니라 마이그인 이유 — 배포는 migrate deploy 만 돌고 시드를 안 돌린다(20261116120000 선례).
INSERT INTO mdm.code_value (code_group_id, code, code_name, display_order)
SELECT cg.code_group_id, 'WORK_ORDER_AUTO_FINALIZE_DAYS', 'W/O 자동 최종 마감 일수', 190
  FROM mdm.code_group cg
 WHERE cg.group_code = 'OPERATION_POLICY'
ON CONFLICT (code_group_id, code) DO NOTHING;
