-- 이동 중 재고(사용자 결정 2026-12-21) — 운영 정책 코드 「보충 출고 이동 중 재고」(REPLENISHMENT_IN_TRANSIT · 공장 범위 · 참거짓 칸).
-- 켜면 그 뒤 확정한 보충 출고는 이동 중(IN_TRANSIT)에 있다가 생산 창고가 받은 양만 재고가 된다. 정책이 없으면 꺼짐. 기본값 행은 넣지 않는다.
-- ⭐ 시드가 아니라 마이그인 이유 — 배포는 migrate deploy 만 돌고 시드를 안 돌린다(20261116120000 선례).
INSERT INTO mdm.code_value (code_group_id, code, code_name, display_order, name_ko, name_vi)
SELECT cg.code_group_id, 'REPLENISHMENT_IN_TRANSIT', '보충 출고 이동 중 재고 사용', 200,
       '보충 출고 이동 중 재고 사용', 'Dùng tồn kho đang vận chuyển cho xuất bổ sung'
  FROM mdm.code_group cg
 WHERE cg.group_code = 'OPERATION_POLICY'
ON CONFLICT (code_group_id, code) DO NOTHING;
