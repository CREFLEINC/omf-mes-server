-- 없앤 화면 권한(W-04-10 제품 폐기 요청 · omf-all-around#395) — 제품 폐기는 제품 현황 관리 탭의 「폐기」 탭 · [일괄 폐기]로 옮겼다.
-- 그 탭의 권한은 재고 현황 관리(W-01-07)다. 옛 권한을 가진 역할이 계속 폐기할 수 있게 W-01-07 을 준 뒤 옛 부여를 지운다.
INSERT INTO app.role_permission (role_id, permission_code)
SELECT rp.role_id, 'W-01-07'
  FROM app.role_permission rp
 WHERE rp.permission_code = 'W-04-10'
ON CONFLICT (role_id, permission_code) DO NOTHING;

DELETE FROM app.role_permission WHERE permission_code = 'W-04-10';
