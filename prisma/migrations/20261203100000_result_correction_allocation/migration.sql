-- 실적 수량 정정 — 정정본도 LOT 배분 행을 쓴다.

-- ① 배분 0 허용. 정정으로 양품이 0 이 된 LOT 도 정정본에 0 행으로 남아야 «정정본에는 늘 배분 행이 있다»가 선다 —
--    배분 행이 없는 정정본은 가장 가까운 조상의 배분으로 읽히므로(배분 없는 옛 정정본 규칙) 0 행이 없으면 옛 수량이 되살아난다.
--    합계 상한 트리거(trg_result_lot_allocation_sum)는 그대로다. 제약 이름은 환경마다 다를 수 있어 정의로 찾는다.
DO $$
DECLARE
  c text;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
     WHERE conrelid = 'production.production_result_lot_allocation'::regclass
       AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%allocated_qty%'
  LOOP
    EXECUTE format('ALTER TABLE production.production_result_lot_allocation DROP CONSTRAINT %I', c);
  END LOOP;
END $$;

ALTER TABLE production.production_result_lot_allocation
  ADD CONSTRAINT ck_production_result_lot_allocation_qty CHECK (allocated_qty >= 0);

-- ② 정정 체인을 아래로 따라가는 질의(현재 배분 판정)가 LOT 조회마다 돈다.
CREATE INDEX ix_production_result_corrects ON production.production_result (corrects_production_result_id);

-- ③ 코드값. ⭐ 배포는 migrate deploy 만 돈다 — seed.ts 에도 같은 값이 있다.
--    정정 사유는 서버가 대조하고 OTHER 에만 자유 입력을 강제하므로 시스템 코드다.
INSERT INTO mdm.code_group (group_code, group_name, is_system_owned)
VALUES ('PRODUCTION_RESULT_CORRECT_REASON', '실적 정정 사유', true)
ON CONFLICT (group_code) DO UPDATE SET is_system_owned = true, updated_at = clock_timestamp();

INSERT INTO mdm.code_value (code_group_id, code, code_name, display_order, name_ko, name_vi)
SELECT cg.code_group_id, v.code, v.code_name, v.display_order, v.code_name, v.name_vi
  FROM mdm.code_group cg
  JOIN (VALUES
    ('PRODUCTION_RESULT_CORRECT_REASON', 'MISENTRY', '오기입', 10, 'Nhập sai'),
    ('PRODUCTION_RESULT_CORRECT_REASON', 'ACTUAL_QTY_DIFF', '실수량 차이', 20, 'Chênh lệch số lượng thực tế'),
    ('PRODUCTION_RESULT_CORRECT_REASON', 'REJUDGE', '양품·불량 재판정', 30, 'Đánh giá lại hàng đạt/lỗi'),
    ('PRODUCTION_RESULT_CORRECT_REASON', 'DUPLICATE_ENTRY', '중복 입력', 40, 'Nhập trùng'),
    ('PRODUCTION_RESULT_CORRECT_REASON', 'OTHER', '기타', 50, 'Khác'),
    ('REISSUE_REASON', 'RESULT_CORRECTION', '수량 정정', 70, 'Chỉnh sửa số lượng')
  ) AS v(group_code, code, code_name, display_order, name_vi) ON cg.group_code = v.group_code
ON CONFLICT (code_group_id, code) DO NOTHING;
