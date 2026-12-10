-- 출고 요청 0시 자동 배포를 공장마다 웹에서 켜고 끈다(사용자 결정 2026-12-10). 환경값 MATERIAL_ISSUE_RELEASE_ENABLED 는
-- 서버 전체 비상 스위치로 남는다. 행이 없는 공장은 꺼짐 — 배포해도 누가 켜기 전에는 러너가 배포하지 않는다.
-- 운영 정책 표에 두지 않는다: 운영 정책 화면(W-05-01)에서도 고칠 수 있게 되어 권한이 두 갈래가 되고, 기간 겹침을 막지 않아
-- 켜고 끌 때마다 행이 쌓인다.
CREATE TABLE logistics.material_issue_release_setting (
    plant_id     bigint      PRIMARY KEY REFERENCES mdm.plant(plant_id),
    auto_enabled boolean     NOT NULL DEFAULT false,
    auto_from    date,
    changed_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
    changed_by   bigint,
    version_no   int         NOT NULL DEFAULT 1,
    CONSTRAINT ck_material_issue_release_setting_auto CHECK (auto_enabled = (auto_from IS NOT NULL)),
    CONSTRAINT ck_material_issue_release_setting_version CHECK (version_no > 0)
);

COMMENT ON TABLE logistics.material_issue_release_setting IS '공장별 출고 요청 0시 자동 배포 켜고 끄기.';
COMMENT ON COLUMN logistics.material_issue_release_setting.auto_from IS
    '이 공장 현지 날짜부터 러너가 출고 작업일이 된 대기 요청을 배포한다. 「내일 0시부터」는 내일. 꺼지면 NULL';
COMMENT ON COLUMN logistics.material_issue_release_setting.changed_by IS '마지막으로 켜거나 끈 계정(app_user)';
