-- 공정은 공장 하나에 속한다(사용자 결정 2026-12-16) — 20261216120000_process_plant 를 실은 릴리스 다음에 건다(블루-그린).
-- 그 사이 옛 코드가 공장 없이 넣은 공정이 있으면 어느 공장인지 사람이 정해야 해 멈춘다.
-- 공장이 하나도 없는 새 DB 는 20261209100000 이 공장보다 먼저 넣은 OQC 만 있다 — 걷는다. seed 가 공장마다 다시 만든다.
DO $$
DECLARE
  orphans text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM mdm.plant) THEN
    DELETE FROM mdm.process WHERE plant_id IS NULL;
  END IF;
  SELECT string_agg(process_code, ', ' ORDER BY process_code) INTO orphans FROM mdm.process WHERE plant_id IS NULL;
  IF orphans IS NOT NULL THEN
    RAISE EXCEPTION '공장이 없는 공정이 있습니다: %', orphans;
  END IF;
END $$;

ALTER TABLE mdm.process ALTER COLUMN plant_id SET NOT NULL;

-- 「어디서든 사용 가능」 단말 자동 배정 — 공장이 빈 공정을 모든 단말에 붙이던 갈래를 걷는다.
CREATE OR REPLACE FUNCTION mdm.assign_process_to_any_process_terminals() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    DELETE FROM mdm.terminal_process tp
     USING mdm.terminal t
     WHERE tp.process_id = NEW.process_id AND t.terminal_id = tp.terminal_id
       AND t.is_any_process AND t.plant_id <> NEW.plant_id;
  END IF;
  INSERT INTO mdm.terminal_process (terminal_id, process_id,
    can_start_work, can_complete_work, can_input_material, can_input_result, can_input_inspection,
    can_print_label, can_cancel_input, can_return_material, can_close_work_order, created_by)
  SELECT t.terminal_id, NEW.process_id, true, true, true, true, true, true, true, true, true, NEW.created_by
    FROM mdm.terminal t
   WHERE t.is_any_process AND t.plant_id = NEW.plant_id
  ON CONFLICT (terminal_id, process_id) DO NOTHING;
  RETURN NEW;
END;
$$;
