-- 없앤 화면 권한(W-01-12 재고조정 · omf-all-around#394) — 조정은 재고 현황 관리(W-01-07)로 옮겼다.
-- ① 재고조정 권한을 가진 역할이 조정을 잃지 않게 현황 관리 권한을 덧붙인다(이미 있으면 그대로).
INSERT INTO app.role_permission (role_id, permission_code)
SELECT rp.role_id, 'W-01-07'
  FROM app.role_permission rp
 WHERE rp.permission_code = 'W-01-12'
ON CONFLICT (role_id, permission_code) DO NOTHING;

-- ② 앱이 더는 내지 않는 부여를 지운다.
DELETE FROM app.role_permission WHERE permission_code = 'W-01-12';
