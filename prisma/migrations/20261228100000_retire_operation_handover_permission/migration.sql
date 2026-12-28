-- 없앤 화면 권한(M-02-01 WIP 공정 이동 스캔 · 사용자 결정 2026-12-28) — 부여를 지운다.
-- 표(production.operation_handover · operation_handover_line)는 이 릴리스가 배포된 다음 릴리스에서 지운다.
DELETE FROM app.role_permission WHERE permission_code = 'M-02-01';
