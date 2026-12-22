-- 읽기만. 오늘 12:00 KST(= 03:00 UTC) 이후 피킹 흔적.
\pset pager off
\echo == 오후에 바뀐 피킹 줄 (지시 · 품목 · LOT · 집은 수량)
select po.picking_order_no, po.status_code as order_status, pl.picking_line_id, pl.line_no, i.item_code,
       l.lot_no, pl.planned_qty, pl.picked_qty, pl.status_code, pl.created_at, pl.updated_at
  from logistics.picking_line pl join logistics.picking_order po using (picking_order_id)
  join mdm.item i on i.item_id = pl.item_id left join trace.lot l on l.lot_id = pl.lot_id
 where pl.updated_at >= timestamptz '2026-12-22 03:00:00+00' or pl.created_at >= timestamptz '2026-12-22 03:00:00+00'
 order by pl.updated_at;
\echo == 오후 재고 거래 (종류별)
select transaction_type_code, source_document_type_code, status_code, count(*), min(recorded_at), max(recorded_at)
  from inventory.inventory_transaction where recorded_at >= timestamptz '2026-12-22 03:00:00+00'
 group by 1,2,3 order by 1,2;
\echo == 오후 출고 전표
select goods_issue_no, issue_type_code, status_code, created_at from logistics.goods_issue
 where created_at >= timestamptz '2026-12-22 03:00:00+00' order by created_at;
\echo == 오후에 생긴 LOT (봉지 분할 등)
select lot_type_code, source_type_code, count(*), min(created_at), max(created_at) from trace.lot
 where created_at >= timestamptz '2026-12-22 03:00:00+00' group by 1,2;
\echo == 오후에 생긴 피킹 지시 · 자재 요청
select 'picking_order' t, count(*) from logistics.picking_order where created_at >= timestamptz '2026-12-22 03:00:00+00'
union all select 'material_issue_request', count(*) from logistics.material_issue_request where created_at >= timestamptz '2026-12-22 03:00:00+00';
\echo == 오늘 전체 피킹 줄 중 집은 것 (오전 포함, 비교용)
select count(*) filter (where picked_qty > 0) picked_lines, min(updated_at) filter (where picked_qty > 0), max(updated_at) filter (where picked_qty > 0) from logistics.picking_line;
