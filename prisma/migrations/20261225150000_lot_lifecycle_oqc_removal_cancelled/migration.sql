-- 생산 창고 OQC 합격에서 뺀 불량을 되돌린다(사용자 결정 2026-12-25) — 판정을 취소하면 불량 LOT 의 재고를 원래 LOT 으로 돌리고 불량 LOT 을 폐번한다.
-- 그 생애 이력의 전이 코드. 생애가 비어 있던 LOT 을 나눴으면 불량 LOT 도 비어 있어 이름을 「사용 중 → 폐번」으로 적는다.
INSERT INTO mdm.code_value (code_group_id, code, code_name, display_order, name_ko, name_vi)
SELECT cg.code_group_id, 'L8', '사용 중 → 폐번(OQC 판정 취소)', 80, '사용 중 → 폐번(OQC 판정 취소)',
       'Đang dùng → hủy (hủy đánh giá OQC)'
  FROM mdm.code_group cg
 WHERE cg.group_code = 'LOT_LIFECYCLE_TRANSITION'
ON CONFLICT (code_group_id, code) DO NOTHING;
