-- 통째 지시서 표시(품목 단위 피킹 1단계 ① · 사용자 결정 2026-12-14). 지금은 피킹 줄이 가리키는 요청 줄로 가르는데,
-- 추천 줄을 없애면 줄이 없는 통째 지시서가 생긴다 — 지시서 머리에 둔다. forward-only.
ALTER TABLE logistics.picking_order ADD COLUMN whole_lot boolean NOT NULL DEFAULT false;

-- 원천 출고 요청이 통째면 참. 블루-그린 전환 중 옛 코드가 만든 지시서는 거짓으로 남으므로 다음 릴리스에서 같은 문장을 한 번 더 돌린다.
UPDATE logistics.picking_order po
   SET whole_lot = true
  FROM logistics.material_issue_request mir
 WHERE po.source_document_type_code = 'MATERIAL_ISSUE_REQUEST'
   AND mir.material_issue_request_id = po.source_document_id
   AND mir.whole_lot
   AND NOT po.whole_lot;
