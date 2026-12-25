-- 자재 요청의 긴급 여부(사용자 결정 2026-12-26) — 생산일 2근무일 전 0시가 지난 뒤에 배포한 W/O 의 자재 요청이다.
-- 제때 배포한 W/O 의 요청이 늦어진 것과 W/O 가 늦게 들어온 것을 화면이 나눠 보인다. 도착 기한은 있던 칸(required_at)에 적는다.
-- 하위 호환: 기본값이 있는 칸을 더하기만 한다 — 옛 코드가 만든 요청은 긴급이 아니다.
ALTER TABLE logistics.material_issue_request
    ADD COLUMN is_urgent boolean NOT NULL DEFAULT false;
COMMENT ON COLUMN logistics.material_issue_request.is_urgent IS '긴급 — 생산일 2근무일 전 0시가 지난 뒤에 배포한 W/O 의 자재 요청';
