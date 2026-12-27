-- 없앤 화면 권한(W-06-25 공급사·품목 기본 정보 · 사용자 결정 2026-11-25) — 부여를 지운다.
-- 표(mdm.supplier_item_default)는 이 릴리스가 배포된 다음 릴리스에서 지운다.
DELETE FROM app.role_permission WHERE permission_code = 'W-06-25';
