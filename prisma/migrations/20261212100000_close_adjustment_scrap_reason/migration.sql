-- POP 폐기 사유 코드(사용자 결정 2026-12-12 · 고객사 검증 뒤 W/O 마감 재고 조정 개편 ③) — POP 「남은 자재」 단계에서 작업자가 폐기 사유를 고른다.
-- ⭐ forward-only — 칸과 코드 그룹을 더하기만 한다. 웹의 자유 입력 사유(reason_text)는 그대로 둔다.

ALTER TABLE production.work_order_close_adjustment ADD COLUMN reason_code varchar(50);
-- 폐기 사유는 글(reason_text)과 코드(reason_code) 중 하나면 된다 — 옛 제약은 글만 받았다. 새 제약이 더 느슨해 배포 중 옛 코드가 써도 걸리지 않는다.
ALTER TABLE production.work_order_close_adjustment DROP CONSTRAINT ck_wo_close_adjustment_reason;
ALTER TABLE production.work_order_close_adjustment ADD CONSTRAINT ck_wo_close_adjustment_reason CHECK (
    CASE kind_code
      WHEN 'SCRAP' THEN (reason_text IS NOT NULL AND btrim(reason_text) <> '') OR reason_code IS NOT NULL
      WHEN 'INPUT_CONFIRM' THEN reason_text IS NOT NULL AND btrim(reason_text) <> ''
      ELSE true
    END);
ALTER TABLE production.work_order_close_adjustment ADD CONSTRAINT ck_wo_close_adjustment_reason_code CHECK (reason_code IS NULL OR kind_code = 'SCRAP');
COMMENT ON COLUMN production.work_order_close_adjustment.reason_code IS '폐기(SCRAP) 사유 코드 — 코드 그룹 SCRAP_REASON. POP 단말 폐기는 필수, 웹은 자유 입력 사유(reason_text)와 둘 중 하나';

INSERT INTO mdm.code_group (group_code, group_name, is_system_owned)
VALUES ('SCRAP_REASON', '폐기 사유', true)
ON CONFLICT (group_code) DO UPDATE SET is_system_owned = true, updated_at = clock_timestamp();

INSERT INTO mdm.code_value (code_group_id, code, code_name, display_order, name_ko, name_vi)
SELECT cg.code_group_id, v.code, v.code_name, v.display_order, v.code_name, v.name_vi
  FROM mdm.code_group cg
  JOIN (VALUES
    ('SCRAP_REASON', 'CONTAMINATED', '오염', 10, 'Nhiễm bẩn'),
    ('SCRAP_REASON', 'DROPPED', '낙하', 20, 'Rơi rớt'),
    ('SCRAP_REASON', 'DEGRADED', '변질', 30, 'Biến chất'),
    ('SCRAP_REASON', 'ETC', '기타', 40, 'Khác')
  ) AS v(group_code, code, code_name, display_order, name_vi) ON v.group_code = cg.group_code
ON CONFLICT (code_group_id, code) DO NOTHING;
