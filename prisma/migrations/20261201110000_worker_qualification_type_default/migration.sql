-- omf-all-around#373 — 작업자 자격에서 자격 유형을 받지 않는다(1단계: 쓰기 중단).
-- 서버가 이 칸을 더는 채우지 않으므로 기본값을 둔다. 실서버 화면이 고를 수 있던 값이 「미정」(PENDING) 하나뿐이라 같은 값으로 채운다.
-- 칸 삭제·유일 색인 재구성은 이 릴리스가 배포된 뒤 다음 릴리스에서 한다(두 릴리스 규칙).
ALTER TABLE mdm.worker_qualification ALTER COLUMN qualification_type_code SET DEFAULT 'PENDING';
