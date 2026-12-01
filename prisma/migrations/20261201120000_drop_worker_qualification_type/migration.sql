-- omf-all-around#373 2단계 — 작업자 자격에서 자격 유형 칸과 자격 유형 공통 코드를 지운다.
-- ⛔ 1단계(자격 유형 쓰기 중단 · 20261201110000_worker_qualification_type_default)가 든 서버가 배포된 뒤에 병합한다.
--    블루-그린 배포 중 옛 코드가 이 칸을 쓰면 실패한다.
-- 자격 행 자체(공정·인증번호·유효기간·인증자)는 그대로 둔다.

-- 유형만 다르고 작업자·공정·유효 시작이 같은 줄이 있으면 새 유일 색인을 만들 수 없다.
-- 어느 줄을 남길지 임의로 정하지 않고 멈춘다 — 그 줄을 먼저 정리하고 다시 적용한다.
DO $$
DECLARE
  duplicated integer;
BEGIN
  SELECT count(*) INTO duplicated FROM (
    SELECT 1 FROM mdm.worker_qualification
    GROUP BY worker_id, COALESCE(process_id, 0), valid_from
    HAVING count(*) > 1
  ) dup;
  IF duplicated > 0 THEN
    RAISE EXCEPTION '자격 유형만 다른 작업자 자격이 % 묶음 있습니다 — 정리한 뒤 적용하세요', duplicated;
  END IF;
END $$;

-- 칸을 지우면 그 칸이 든 색인(uq_worker_qualification · ix_worker_qualification_worker)도 함께 지워진다.
ALTER TABLE mdm.worker_qualification DROP COLUMN qualification_type_code;

CREATE UNIQUE INDEX uq_worker_qualification
ON mdm.worker_qualification (
    worker_id,
    COALESCE(process_id, 0),
    valid_from
);

CREATE INDEX ix_worker_qualification_worker ON mdm.worker_qualification (worker_id);

DELETE FROM mdm.code_value cv
USING mdm.code_group cg
WHERE cv.code_group_id = cg.code_group_id
  AND cg.group_code = 'QUALIFICATION_TYPE';

DELETE FROM mdm.code_group WHERE group_code = 'QUALIFICATION_TYPE';
