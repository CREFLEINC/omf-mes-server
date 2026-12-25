-- 생산 POP 반납 라벨 재발행 — 사람이 고를 수 있는 일반 사유다(사용자 결정 2026-12-25 · #1855).
INSERT INTO mdm.code_value (code_group_id, code, code_name, display_order, name_ko, name_vi)
SELECT cg.code_group_id, 'RETURN', '반납', 90, '반납', 'Trả lại'
  FROM mdm.code_group cg
 WHERE cg.group_code = 'REISSUE_REASON'
ON CONFLICT (code_group_id, code) DO NOTHING;
