-- 생산 창고 OQC 판정 취소(사용자 결정 2026-12-25)가 쓰는 코드값 — 검사 성적서 상태 「취소」와, LOT 을 판정 전 상태로 되돌리는 전이 셋.
-- ⭐ 시드가 아니라 마이그인 이유 — 배포는 migrate deploy 만 돌고 시드를 안 돌린다. seed.ts 에도 같은 줄을 둔다.
INSERT INTO mdm.code_value (code_group_id, code, code_name, display_order, name_ko, name_vi)
SELECT cg.code_group_id, v.code, v.code_name, v.display_order, v.code_name, v.name_vi
  FROM mdm.code_group cg
  JOIN (VALUES
    ('INSPECTION_RESULT_STATUS', 'CANCELLED', '취소', 30, 'Đã hủy'),
    ('LOT_STATUS_TRANSITION', 'C33', 'OQC 판정 취소 → 정상', 260, 'Hủy đánh giá OQC → bình thường'),
    ('LOT_STATUS_TRANSITION', 'C34', 'OQC 판정 취소 → 검사 대기', 270, 'Hủy đánh giá OQC → chờ kiểm tra'),
    ('LOT_STATUS_TRANSITION', 'C35', 'OQC 판정 취소 → 불량', 280, 'Hủy đánh giá OQC → lỗi')
  ) AS v(group_code, code, code_name, display_order, name_vi) ON v.group_code = cg.group_code
ON CONFLICT (code_group_id, code) DO NOTHING;
