-- 「반품」 처분(공급사로 돌려보냄)이 쓰는 코드값 — LOT 상태 전이 C32 와, 반품·폐기 처분이 수입검사 대기 보류를 닫는 사유 둘.
-- ⭐ 시드가 아니라 마이그인 이유 — 배포는 migrate deploy 만 돌고 시드를 안 돌린다. seed.ts 에도 같은 줄을 둔다.
INSERT INTO mdm.code_value (code_group_id, code, code_name, display_order, name_ko, name_vi)
SELECT cg.code_group_id, v.code, v.code_name, v.display_order, v.code_name, v.name_vi
  FROM mdm.code_group cg
  JOIN (VALUES
    ('LOT_STATUS_TRANSITION', 'C32', '처분 반품 → 불량(반품 대기)', 250, 'Xử lý trả hàng → lỗi (chờ trả)'),
    ('LOT_HOLD_RELEASE_REASON', 'DISPOSITION_RETURN', '처분 반품', 100, 'Xử lý trả hàng'),
    ('LOT_HOLD_RELEASE_REASON', 'DISPOSITION_SCRAP', '처분 폐기', 110, 'Xử lý hủy')
  ) AS v(group_code, code, code_name, display_order, name_vi) ON v.group_code = cg.group_code
ON CONFLICT (code_group_id, code) DO NOTHING;
