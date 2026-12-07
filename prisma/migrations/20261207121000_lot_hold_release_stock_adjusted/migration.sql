-- 재고 조정 반영으로 LOT 재고가 수량 지정 보류의 합보다 줄면 서버가 그 보류를 남은 재고까지 줄인다(omf-all-around#451).
-- 품질 부분 해제와 같은 길(원 행을 닫고 잔량 행을 세운다)이라 닫힌 행에 해제 사유가 필요하다 — 사람이 푼 해제와 이력에서 가르려고 값을 따로 둔다.
-- ⭐ 시드가 아니라 마이그인 이유 — 배포는 migrate deploy 만 돌고 시드를 안 돌린다. seed.ts 에도 같은 줄이 있다.
INSERT INTO mdm.code_value (code_group_id, code, code_name, display_order, name_ko, name_vi)
SELECT cg.code_group_id, 'STOCK_ADJUSTED', '재고 조정 감소', 90, '재고 조정 감소', 'Giảm do điều chỉnh tồn kho'
  FROM mdm.code_group cg
 WHERE cg.group_code = 'LOT_HOLD_RELEASE_REASON'
ON CONFLICT (code_group_id, code) DO NOTHING;
