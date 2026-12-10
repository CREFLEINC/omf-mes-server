-- 운영 정책 코드 「자재 반납 허용 %」(MATERIAL_RETURN_TOLERANCE_PCT · 숫자 칸 · 품목·공정·공장 범위 · 사용자 결정 2026-12-10).
-- 반납 입고 상한 = 실적 기준 남은 양 + 기대 사용량 × 이 % — 정책이 없으면 0 이다. 기본값 행은 넣지 않는다.
-- ⭐ 시드가 아니라 마이그인 이유 — 배포는 migrate deploy 만 돌고 시드를 안 돌린다(20261129120000 선례).
INSERT INTO mdm.code_value (code_group_id, code, code_name, display_order)
SELECT cg.code_group_id, 'MATERIAL_RETURN_TOLERANCE_PCT', '자재 반납 허용 %', 200
  FROM mdm.code_group cg
 WHERE cg.group_code = 'OPERATION_POLICY'
ON CONFLICT (code_group_id, code) DO NOTHING;
