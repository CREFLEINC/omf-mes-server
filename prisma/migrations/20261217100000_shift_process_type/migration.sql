-- 교대에 공정 유형을 둔다(사용자 결정 2026-12-16) — 사출과 조립은 교대·휴식 시간이 달라 주·야가 두 종류씩 필요하다.
-- 비우면 공통 교대다. 그 공정 유형의 교대가 하나라도 있으면 그 유형만 쓰고, 없으면 공통 교대를 쓴다.
-- 기존 교대는 비운 채로 둔다 — 지금 동작 그대로다. 값 검사는 공통코드 PROCESS_TYPE 으로 서버가 한다(mdm.process 와 같다).
ALTER TABLE mdm.shift ADD COLUMN process_type_code varchar(50);
COMMENT ON COLUMN mdm.shift.process_type_code IS '공정 유형(공통코드 PROCESS_TYPE) — 비우면 공통 교대';
