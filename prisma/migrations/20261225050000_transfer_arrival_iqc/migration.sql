-- 공장간 이동 도착 검사(사용자 결정 2026-12-25). 도착한 자재 관리 LOT 을 「이동 한 건의 품목마다 한 번」 수입검사한다.
-- lot.inbound_lot_id 는 보낸 공장의 원래 입하 LOT 그대로 둔다(최종 마감 · 구매입고 · 역추적이 그 연결을 쓴다) —
-- 그래서 검사 의뢰가 LOT 묶음을 직접 가리킨다. 표 · 칸을 더하기만 한다(옛 코드는 새 유형 행을 만들지 않는다).

CREATE TABLE quality.inspection_request_lot (
    inspection_request_id BIGINT NOT NULL REFERENCES quality.inspection_request (inspection_request_id),
    lot_id                BIGINT NOT NULL REFERENCES trace.lot (lot_id),
    created_at            TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
    CONSTRAINT inspection_request_lot_pkey PRIMARY KEY (inspection_request_id, lot_id)
);
CREATE INDEX ix_inspection_request_lot_lot ON quality.inspection_request_lot (lot_id);

ALTER TABLE quality.inspection_request
    ADD COLUMN stock_transfer_id BIGINT REFERENCES logistics.stock_transfer (stock_transfer_id);

-- 이동 한 건의 품목마다 «살아 있는» 도착 검사 하나.
CREATE UNIQUE INDEX uq_iqc_inspection_request_transfer_item ON quality.inspection_request (stock_transfer_id, item_id)
    WHERE inspection_type_code = 'IQC' AND stock_transfer_id IS NOT NULL AND status_code <> 'CANCELLED';

-- 도착 검사도 완료면 종합 판정 · 확정 시각이 있어야 한다(입하 LOT 요청의 ck_inspection_request_iqc_confirmed 와 같은 뜻).
ALTER TABLE quality.inspection_request ADD CONSTRAINT ck_inspection_request_transfer_iqc_confirmed CHECK (
    status_code <> 'COMPLETED' OR stock_transfer_id IS NULL
    OR (overall_judgment_code IS NOT NULL AND confirmed_at IS NOT NULL));

-- LOT 상태 전이 코드 — 도착한 정상 LOT 을 검사 대기로. ⭐ 시드가 아니라 마이그인 이유는 배포가 migrate deploy 만 돌기 때문이다.
INSERT INTO mdm.code_value (code_group_id, code, code_name, display_order, name_ko, name_vi)
SELECT cg.code_group_id, 'C36', '공장간 이동 도착 → 검사 대기', 290, '공장간 이동 도착 → 검사 대기', 'Hàng chuyển từ nhà máy khác đến → chờ kiểm tra'
  FROM mdm.code_group cg WHERE cg.group_code = 'LOT_STATUS_TRANSITION'
ON CONFLICT (code_group_id, code) DO NOTHING;
