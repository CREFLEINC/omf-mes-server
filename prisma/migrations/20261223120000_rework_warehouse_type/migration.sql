-- 재작업창고 — OQC 불합격 LOT 을 재작업하려고 옮겨 두는 창고(omf-all-around#523 · 사용자 결정 2026-12-23).
-- ⭐ 배포는 migrate deploy 만 돈다 — prisma/seed.ts 에도 같은 값이 있다.

-- ① 코드 값 — 예전에 내린 값을 다시 세운다.
INSERT INTO mdm.code_value (code_group_id, code, code_name, display_order)
SELECT cg.code_group_id, 'REWORK', '재작업창고', 70
  FROM mdm.code_group cg
 WHERE cg.group_code = 'WAREHOUSE_TYPE'
ON CONFLICT (code_group_id, code) DO UPDATE
   SET is_active = true, code_name = EXCLUDED.code_name, display_order = EXCLUDED.display_order;

-- ② ERP 창고 WH11(REWORK WH) — 유형을 사람이 이미 바꿔 둔 곳은 건드리지 않는다.
UPDATE mdm.warehouse
   SET warehouse_type_code = 'REWORK', updated_at = clock_timestamp(), version_no = version_no + 1
 WHERE warehouse_code = 'WH11' AND warehouse_type_code = 'GENERAL';
