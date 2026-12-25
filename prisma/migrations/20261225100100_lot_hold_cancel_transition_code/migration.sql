-- 창고 PDA 보류 등록 취소(사용자 결정 2026-12-25)가 LOT 을 정상으로 되돌리는 전이의 코드값.
-- ⭐ 시드가 아니라 마이그인 이유 — 배포는 migrate deploy 만 돌고 시드를 안 돌린다. seed.ts 에도 같은 줄을 둔다.
INSERT INTO mdm.code_value (code_group_id, code, code_name, display_order, name_ko, name_vi)
SELECT cg.code_group_id, 'C37', '보류 등록 취소 → 정상', 300, '보류 등록 취소 → 정상', 'Hủy tạm giữ → bình thường'
  FROM mdm.code_group cg
 WHERE cg.group_code = 'LOT_STATUS_TRANSITION'
ON CONFLICT (code_group_id, code) DO NOTHING;
