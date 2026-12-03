-- omf-all-around#402 (1단계) — 단말은 «쓰는 공정»만 고르고 공정별 기능 권한은 뺀다.

-- ① 어디서든 사용 가능한 단말. 켜진 단말은 모든 공정의 구성 줄을 서버가 채워 둔다 —
--    단말-공정 배정을 읽는 판정(작업 시작·투입·실적·마감·반납·문서 발행 등)을 고치지 않고 「모든 공정」이 된다.
ALTER TABLE mdm.terminal ADD COLUMN is_any_process boolean NOT NULL DEFAULT false;

-- ② 배정 = 모든 기능 켬. 기존 줄도 모두 켠다(기능 컬럼은 2단계에서 걷어 낸다).
UPDATE mdm.terminal_process
   SET can_start_work = true, can_complete_work = true, can_input_material = true,
       can_input_result = true, can_input_inspection = true, can_print_label = true,
       can_cancel_input = true, can_return_material = true, can_close_work_order = true;

-- ③ 새 공정은 어디서든 사용 가능한 단말에 자동으로 배정한다.
--    트리거인 이유 — 공정은 관리 화면·ERP 받기·초기 데이터 SQL 어느 길로도 생긴다. 한 길이라도 빠지면 그 공정에서 막힌다.
CREATE FUNCTION mdm.assign_process_to_any_process_terminals() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO mdm.terminal_process (terminal_id, process_id,
    can_start_work, can_complete_work, can_input_material, can_input_result, can_input_inspection,
    can_print_label, can_cancel_input, can_return_material, can_close_work_order, created_by)
  SELECT t.terminal_id, NEW.process_id, true, true, true, true, true, true, true, true, true, NEW.created_by
    FROM mdm.terminal t
   WHERE t.is_any_process
  ON CONFLICT (terminal_id, process_id) DO NOTHING;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_process_any_process_terminals
  AFTER INSERT ON mdm.process
  FOR EACH ROW EXECUTE FUNCTION mdm.assign_process_to_any_process_terminals();
