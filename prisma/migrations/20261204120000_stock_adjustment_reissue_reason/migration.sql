-- 창고 POP 「수량 변경 라벨」(omf-all-around#408) — 재고 조정·실사로 수량이 바뀐 LOT 라벨을 다시 낼 때 서버가 붙이는 재발행 사유.
-- 실제 조정 사유와 조정 번호는 발행 기록 비고에 남긴다. 사람이 고르는 사유 목록에서는 뺀다(LOT_SPLIT 과 같다).
-- ⭐ 배포는 migrate deploy 만 돈다 — seed.ts 에도 같은 값이 있다.
INSERT INTO mdm.code_value (code_group_id, code, code_name, display_order, name_ko, name_vi)
SELECT cg.code_group_id, 'STOCK_ADJUSTMENT', '재고 조정·실사', 80, '재고 조정·실사', 'Điều chỉnh tồn kho'
  FROM mdm.code_group cg
 WHERE cg.group_code = 'REISSUE_REASON'
ON CONFLICT (code_group_id, code) DO NOTHING;
