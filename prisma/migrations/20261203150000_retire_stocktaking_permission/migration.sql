-- 재고실사 화면(W-01-04)을 없애고 실사를 현황 관리(W-01-07)에서 한다(omf-all-around#393).
-- 재고실사 권한이 있던 역할은 현황 관리 권한을 받아 실사를 계속할 수 있게 한 뒤, 없앤 권한의 부여를 지운다.
INSERT INTO app.role_permission (role_id, permission_code)
SELECT rp.role_id, 'W-01-07' FROM app.role_permission rp WHERE rp.permission_code = 'W-01-04'
ON CONFLICT (role_id, permission_code) DO NOTHING;
DELETE FROM app.role_permission WHERE permission_code = 'W-01-04';
