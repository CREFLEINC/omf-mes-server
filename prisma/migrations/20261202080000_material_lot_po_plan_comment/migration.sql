-- 입하 마감 배정이 자재 관리 LOT 의 P/O 라인을 먼저 따른다(사용자 2026-12-01).
-- 옛 주석 「입하 마감 배정과는 따로다(배정은 발주일 순 그대로)」가 틀린 말이 돼 고친다 — 구조·데이터 변경 없음.
COMMENT ON COLUMN trace.material_lot_po_plan.purchase_order_line_id IS '만들 때 채운 P/O 라인 — 입하 마감이 이 라인을 잔량까지 먼저 채우고, 넘는 양만 발주일 순으로 배정한다';
