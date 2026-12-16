-- 공정을 공장 하나에 둔다(사용자 결정 2026-12-16 · 11-25 「공정은 공통」을 뒤집음). 공정 코드는 공장 안에서 유일하다 —
-- 두 공장이 같은 코드(예: IQC)를 쓸 수 있다.
-- ⭐ forward-only. NOT NULL 은 다음 릴리스에서 건다 — 블루-그린 전환 중 옛 코드가 plant_id 없이 공정을 넣는다.

ALTER TABLE mdm.process ADD COLUMN plant_id bigint REFERENCES mdm.plant(plant_id);
COMMENT ON COLUMN mdm.process.plant_id IS '공정이 속한 공장 — 공정 코드는 이 공장 안에서 유일';

-- 기존 공정은 모두 PL11(부품 사업부)이다 — 2026-12-16 로컬·현장 모두 공정 13개가 PL11 에서만 쓰였다.
-- 공장이 분명한 참조 중 PL11 이 아닌 공장이 있으면 손으로 나눠야 하므로 멈춘다.
DO $$
DECLARE
  pl11 bigint;
  found text;
BEGIN
  -- 공장이 하나도 없는 새 DB(시드만 든 개발·시험 DB) — 시스템 공정 OQC 만 있고 정할 공장이 없다.
  IF NOT EXISTS (SELECT 1 FROM mdm.process) OR NOT EXISTS (SELECT 1 FROM mdm.plant) THEN RETURN; END IF;
  SELECT plant_id INTO pl11 FROM mdm.plant WHERE plant_code = 'PL11';
  IF pl11 IS NULL THEN
    RAISE EXCEPTION '공장 PL11 이 없어 기존 공정의 공장을 정할 수 없습니다.';
  END IF;
  SELECT string_agg(DISTINCT p.process_code, ', ') INTO found
    FROM mdm.process p
    JOIN (
      SELECT process_id, plant_id FROM mdm.equipment WHERE process_id IS NOT NULL
      UNION ALL SELECT process_id, plant_id FROM mdm.item_resource_map WHERE process_id IS NOT NULL
      UNION ALL SELECT process_id, plant_id FROM app.operation_policy WHERE process_id IS NOT NULL
      UNION ALL SELECT tp.process_id, t.plant_id FROM mdm.terminal_process tp
                  JOIN mdm.terminal t ON t.terminal_id = tp.terminal_id WHERE NOT t.is_any_process
    ) u ON u.process_id = p.process_id
   WHERE u.plant_id <> pl11;
  IF found IS NOT NULL THEN
    RAISE EXCEPTION 'PL11 이 아닌 공장에서 쓰이는 공정이 있습니다: %', found;
  END IF;
  UPDATE mdm.process SET plant_id = pl11 WHERE plant_id IS NULL;
END $$;

ALTER TABLE mdm.process DROP CONSTRAINT process_process_code_key;
ALTER TABLE mdm.process ADD CONSTRAINT uq_process_plant_code UNIQUE (plant_id, process_code);

-- 수입·출하검사 불량은 공정을 안 주면 그 공장의 IQC·OQC 공정이 들어간다 — 두 공장이 같은 코드를 쓴다(사용자 결정 2026-12-16).
-- 없는 공장에 있는 것을 베낀다. 이름은 고객이 바꿨을 수 있어 있는 행을 따른다.
INSERT INTO mdm.process (plant_id, process_code, process_name, name_vi, process_type_code)
SELECT pl.plant_id, src.process_code, src.process_name, src.name_vi, src.process_type_code
  FROM mdm.plant pl
 CROSS JOIN (SELECT DISTINCT ON (process_code) process_code, process_name, name_vi, process_type_code
               FROM mdm.process WHERE process_code IN ('IQC', 'OQC') ORDER BY process_code, process_id) src
 WHERE NOT EXISTS (SELECT 1 FROM mdm.process p WHERE p.plant_id = pl.plant_id AND p.process_code = src.process_code);

-- 「어디서든 사용 가능」 단말(omf-all-around#402)은 이제 자기 공장 공정만 갖는다.
-- 새 공정·공장을 옮긴 공정을 그 공장의 단말에만 붙인다(공장이 빈 공정은 NOT NULL 전까지 모두에 붙인다).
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
   WHERE t.is_any_process AND (NEW.plant_id IS NULL OR t.plant_id = NEW.plant_id)
  ON CONFLICT (terminal_id, process_id) DO NOTHING;
  RETURN NEW;
END;
$$;

DROP TRIGGER trg_process_any_process_terminals ON mdm.process;
CREATE TRIGGER trg_process_any_process_terminals
  AFTER INSERT OR UPDATE OF plant_id ON mdm.process
  FOR EACH ROW EXECUTE FUNCTION mdm.assign_process_to_any_process_terminals();

-- 위 IQC·OQC 베끼기까지 마친 뒤 다른 공장 공정 줄을 걷는다 — 베낀 공정은 옛 트리거가 모든 「어디서든」 단말에 붙였다.
DELETE FROM mdm.terminal_process tp
 USING mdm.terminal t, mdm.process p
 WHERE t.terminal_id = tp.terminal_id AND p.process_id = tp.process_id
   AND t.is_any_process AND p.plant_id <> t.plant_id;
