-- 창고 PDA LOT 보류(사용자 결정 2026-12-25)가 쓰는 코드값 — 보류 사유 「파손」·「오품」과 해제 사유 「등록 취소」.
-- ⭐ 시드가 아니라 마이그인 이유 — 배포는 migrate deploy 만 돌고 시드를 안 돌린다. seed.ts 에도 같은 줄을 둔다.
INSERT INTO mdm.code_value (code_group_id, code, code_name, display_order, name_ko, name_vi)
SELECT cg.code_group_id, v.code, v.code_name, v.display_order, v.code_name, v.name_vi
  FROM mdm.code_group cg
  JOIN (VALUES
    ('LOT_HOLD_REASON', 'DAMAGED', '파손', 52, 'Hư hỏng'),
    ('LOT_HOLD_REASON', 'WRONG_ITEM', '오품', 54, 'Sai hàng'),
    ('LOT_HOLD_RELEASE_REASON', 'REGISTRATION_CANCELLED', '등록 취소', 120, 'Hủy đăng ký tạm giữ')
  ) AS v(group_code, code, code_name, display_order, name_vi) ON v.group_code = cg.group_code
ON CONFLICT (code_group_id, code) DO NOTHING;

-- PDA 가 사유를 고르는 목록이다 — 기존 사유 6개는 베트남어 이름이 없었다. 비어 있을 때만 채운다(현장에서 고친 이름은 그대로 둔다).
UPDATE mdm.code_value v
   SET name_ko = COALESCE(v.name_ko, v.code_name), name_vi = COALESCE(v.name_vi, n.name_vi)
  FROM mdm.code_group g, (VALUES
    ('INCOMING_INSPECTION_WAIT', 'Chờ kiểm tra đầu vào'),
    ('FOREIGN_MATTER_SUSPECTED', 'Nghi lẫn dị vật'),
    ('DIMENSION_ABNORMAL', 'Kích thước bất thường'),
    ('APPEARANCE_ABNORMAL', 'Ngoại quan bất thường'),
    ('CLAIM_RECALL', 'Khiếu nại · Thu hồi'),
    ('OTHER', 'Khác')
  ) AS n(code, name_vi)
 WHERE g.code_group_id = v.code_group_id AND g.group_code = 'LOT_HOLD_REASON' AND v.code = n.code;
