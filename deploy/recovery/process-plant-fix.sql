-- 개발 서버 전용 1회 정리 (2026-12-22 사용자 결정): 20261216120000_process_plant 실패 복구
-- PL13 시범 설비 INJ-01 · ASM-01 의 공정 연결만 끊고, 실패 기록을 rolled-back 으로 표시한다.
\set ON_ERROR_STOP on
BEGIN;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_schema='mdm' AND table_name='process' AND column_name='plant_id') THEN
    RAISE EXCEPTION 'mdm.process.plant_id 가 이미 있다 — 중간 적용 상태라 멈춘다';
  END IF;
  IF (SELECT count(*) FROM public._prisma_migrations
       WHERE migration_name='20261216120000_process_plant' AND finished_at IS NULL AND rolled_back_at IS NULL) <> 1 THEN
    RAISE EXCEPTION '실패 기록이 예상(미완료 1건)과 다르다 — 멈춘다';
  END IF;
END $$;

SELECT e.equipment_id, e.equipment_code, pl.plant_code, e.process_id, e.production_line_id
  FROM mdm.equipment e JOIN mdm.plant pl USING (plant_id)
 WHERE pl.plant_code <> 'PL11' AND e.process_id IS NOT NULL;

DO $$ DECLARE n int; found text; BEGIN
  UPDATE mdm.equipment e SET process_id = NULL, updated_at = now()
    FROM mdm.plant pl
   WHERE pl.plant_id = e.plant_id AND pl.plant_code = 'PL13'
     AND e.equipment_code IN ('INJ-01', 'ASM-01') AND e.process_id IS NOT NULL;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 2 THEN RAISE EXCEPTION '바뀐 설비가 2건이 아니다: %', n; END IF;
  RAISE NOTICE '공정 연결을 끊은 설비: % 건', n;

  -- 마이그레이션과 같은 검사를 다시 한다 — 남은 것이 있으면 되돌린다
  SELECT string_agg(DISTINCT p.process_code, ', ') INTO found
    FROM mdm.process p
    JOIN (
      SELECT process_id, plant_id FROM mdm.equipment WHERE process_id IS NOT NULL
      UNION ALL SELECT process_id, plant_id FROM mdm.item_resource_map WHERE process_id IS NOT NULL
      UNION ALL SELECT process_id, plant_id FROM app.operation_policy WHERE process_id IS NOT NULL
      UNION ALL SELECT tp.process_id, t.plant_id FROM mdm.terminal_process tp
                  JOIN mdm.terminal t ON t.terminal_id = tp.terminal_id WHERE NOT t.is_any_process
    ) u ON u.process_id = p.process_id
   WHERE u.plant_id <> (SELECT plant_id FROM mdm.plant WHERE plant_code = 'PL11');
  IF found IS NOT NULL THEN RAISE EXCEPTION '아직 PL11 밖에서 쓰이는 공정: %', found; END IF;

  UPDATE public._prisma_migrations SET rolled_back_at = now()
   WHERE migration_name = '20261216120000_process_plant' AND finished_at IS NULL AND rolled_back_at IS NULL;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'rolled-back 표시가 1건이 아니다: %', n; END IF;
END $$;

COMMIT;

SELECT equipment_id, equipment_code, plant_id, process_id FROM mdm.equipment WHERE equipment_code IN ('INJ-01','ASM-01');
SELECT migration_name, finished_at, rolled_back_at FROM public._prisma_migrations WHERE migration_name='20261216120000_process_plant';
