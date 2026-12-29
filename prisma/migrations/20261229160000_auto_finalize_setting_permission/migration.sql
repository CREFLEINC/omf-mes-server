-- 자동 마감 설정(사용자 결정 2026-12-29) — 새 화면 W-CO-16 권한을 공장 근무일 설정(W-CO-15) 보유 역할에 준다.
-- 시드는 기본 역할에 권한을 주지 않는 관례라 기존 DB 는 여기서 준다(20261125170000 선례).
INSERT INTO app.role_permission (role_id, permission_code)
SELECT rp.role_id, 'W-CO-16'
  FROM app.role_permission rp
 WHERE rp.permission_code = 'W-CO-15'
ON CONFLICT (role_id, permission_code) DO NOTHING;
