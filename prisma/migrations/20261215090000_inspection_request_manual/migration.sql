-- 검사 수동 등록(IQC · PQC · OQC · 사용자 결정 2026-12-15) — 자동 의뢰가 생기지 않는 공정의 검사 결과를 관리웹이 의뢰+결과 한 번에 남긴다.
-- 판정은 기록만 남긴다 — LOT 상태 · 부적합 · 보류 · ERP 에 손대지 않는다.
-- ⭐ forward-only — 새 표와 코드값을 더하기만 한다.

-- ① 수동 의뢰의 연결. 의뢰 행(target_type_code = 'MANUAL')의 lot_id · work_order_id 는 비워 둔다 —
--    실적 등록의 PQC 확인처럼 그 칸으로 의뢰를 찾는 기존 흐름이 수동 건을 진짜 검사로 읽지 않게 연결을 이 표에만 둔다.
CREATE TABLE quality.inspection_request_manual (
    inspection_request_id bigint      PRIMARY KEY REFERENCES quality.inspection_request(inspection_request_id),
    process_id            bigint      REFERENCES mdm.process(process_id),
    work_order_id         bigint      REFERENCES production.work_order(work_order_id),
    production_line_id    bigint      REFERENCES mdm.production_line(production_line_id),
    lot_id                bigint      REFERENCES trace.lot(lot_id),
    supplier_id           bigint      REFERENCES mdm.partner(partner_id),
    shipment_request_id   bigint      REFERENCES logistics.shipment_request(shipment_request_id),
    created_at            timestamptz NOT NULL DEFAULT clock_timestamp(),
    created_by            bigint      REFERENCES app.app_user(app_user_id),
    updated_at            timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_by            bigint      REFERENCES app.app_user(app_user_id)
);
COMMENT ON TABLE quality.inspection_request_manual IS
  '수동 검사 의뢰(target_type_code = MANUAL)의 연결 — 기존 흐름이 수동 건을 읽지 않게 의뢰 행의 LOT · W/O 칸 대신 여기에 둔다';
CREATE INDEX ix_inspection_request_manual_process ON quality.inspection_request_manual (process_id);
CREATE INDEX ix_inspection_request_manual_work_order ON quality.inspection_request_manual (work_order_id);
CREATE INDEX ix_inspection_request_manual_lot ON quality.inspection_request_manual (lot_id);
CREATE INDEX ix_inspection_request_manual_supplier ON quality.inspection_request_manual (supplier_id);

-- ② 이력 사건. 배포는 migrate 만 돌아 seed.ts 와 같은 줄을 여기서도 넣는다.
INSERT INTO mdm.code_value (code_group_id, code, code_name, display_order, name_ko, name_vi)
SELECT cg.code_group_id, v.code, v.code_name, v.display_order, v.code_name, v.name_vi
  FROM mdm.code_group cg
  JOIN (VALUES
    ('INSPECTION_REQUEST_EVENT_TYPE', 'MANUAL_CREATED', '수동 등록', 120, 'Đăng ký thủ công'),
    ('INSPECTION_REQUEST_EVENT_TYPE', 'MANUAL_UPDATED', '수동 수정', 130, 'Sửa thủ công'),
    ('INSPECTION_REQUEST_EVENT_TYPE', 'MANUAL_CANCELLED', '수동 취소', 140, 'Hủy thủ công')
  ) AS v(group_code, code, code_name, display_order, name_vi) ON v.group_code = cg.group_code
ON CONFLICT (code_group_id, code) DO NOTHING;
