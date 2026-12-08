-- 출하검사(OQC) 공정 1행(사용자 결정 2026-12-09) — OQC 불합격 사유(불량 기록)의 발생·검출 공정으로 쓴다(defect_record 두 칸 NOT NULL).
-- 수입검사(IQC) 공정과 같은 방식인데 마이그레이션으로 넣는다 — 사람이 SQL 을 빠뜨리면 OQC 불량 저장이 400 이 된다.
-- 코드가 OQC 인 공정이 이미 있으면 그대로 쓴다(이름·유형을 바꾸지 않는다).
INSERT INTO mdm.process (process_code, process_name, process_type_code)
VALUES ('OQC', '출하검사', 'INSPECTION')
ON CONFLICT (process_code) DO NOTHING;
