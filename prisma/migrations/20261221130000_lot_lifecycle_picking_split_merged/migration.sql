-- 피킹 때 봉지 분할(사용자 결정 2026-12-21) — 봉지 수를 줄이면 봉지 재고를 원래 상자 LOT 으로 합치고 봉지 LOT 을 폐번한다.
-- 그 생애 이력의 전이 코드. 자재 LOT 은 생애가 비어(사용 중) 있거나 활성이라 이름을 「사용 중 → 폐번」으로 적는다.
INSERT INTO mdm.code_value (code_group_id, code, code_name, display_order, name_ko, name_vi)
SELECT cg.code_group_id, 'L7', '사용 중 → 폐번(피킹 봉지 되돌림)', 70, '사용 중 → 폐번(피킹 봉지 되돌림)',
       'Đang dùng → hủy (trả túi lấy hàng về thùng)'
  FROM mdm.code_group cg
 WHERE cg.group_code = 'LOT_LIFECYCLE_TRANSITION'
ON CONFLICT (code_group_id, code) DO NOTHING;
