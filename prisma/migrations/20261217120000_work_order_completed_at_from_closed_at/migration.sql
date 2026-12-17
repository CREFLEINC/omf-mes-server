-- 마감된 W/O 의 completed_at 을 closed_at 으로 채운다(사용자 결정 2026-12-17). 마감이 completed_at 을 찍지 않아
-- 끝난 W/O 가 진행현황에서 「지연」으로 셈해졌다. 이후 마감은 두 칸을 같은 시각으로 찍는다.
-- ⚠ 마감 W/O 의 UPDATE 를 막는 트리거와 updated_at 을 찍는 트리거를 이 채움 동안만 끈다 — 마감 행의 수정 시각이
--    바뀌면 「마감 뒤 수정됐다」로 읽힌다(20261022150000 과 같은 방식).
ALTER TABLE production.work_order DISABLE TRIGGER trg_work_order_closed_immutable;
ALTER TABLE production.work_order DISABLE TRIGGER trg_work_order_set_updated_at;
UPDATE production.work_order
   SET completed_at = closed_at
 WHERE closed_at IS NOT NULL
   AND completed_at IS NULL;
ALTER TABLE production.work_order ENABLE TRIGGER trg_work_order_set_updated_at;
ALTER TABLE production.work_order ENABLE TRIGGER trg_work_order_closed_immutable;
