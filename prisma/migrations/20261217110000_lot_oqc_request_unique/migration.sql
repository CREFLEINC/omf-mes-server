-- 생산 창고 OQC(사용자 결정 2026-12-16) — 출하작업지시가 나오기 전에 LOT 을 검사한다. LOT 마다 살아 있는 의뢰는 하나이고 재검은 회차로 쌓는다.
CREATE UNIQUE INDEX uq_oqc_inspection_request_lot
  ON quality.inspection_request (lot_id)
  WHERE inspection_type_code = 'OQC' AND target_type_code = 'LOT'
    AND lot_id IS NOT NULL AND status_code <> 'CANCELLED';
