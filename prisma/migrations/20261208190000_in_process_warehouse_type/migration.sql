-- 재공창고 — 창고에 넣기 전의 생산품(반제품)이 머무는 자리(사용자 결정 2026-12-08).
-- 실적이 여기에 재고를 잡고, 다음 W/O 의 투입 스캔이나 제품 입고가 여기서 꺼낸다. 출고 요청·피킹·보충의 출발 창고가 아니다.
-- ⭐ 배포는 migrate deploy 만 돈다 — prisma/seed.ts 에도 같은 값이 있다.
INSERT INTO mdm.code_value (code_group_id, code, code_name, display_order)
SELECT cg.code_group_id, 'IN_PROCESS', '재공창고', 60
  FROM mdm.code_group cg
 WHERE cg.group_code = 'WAREHOUSE_TYPE'
ON CONFLICT (code_group_id, code) DO UPDATE SET is_active = true, code_name = EXCLUDED.code_name;
