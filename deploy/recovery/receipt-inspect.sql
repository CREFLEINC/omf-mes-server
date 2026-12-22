-- 읽기만. 생산창고 입고 대기 목록에 출고가 안 뜨는 이유 확인.
\pset pager off
\echo == 오늘 피킹 출고 (도착지 · 출발 창고 · 입고 여부)
select gi.goods_issue_no, gi.issue_type_code, gi.status_code, gi.destination_type_code, gi.destination_id,
       dl.location_code dest_loc, dw.warehouse_code dest_wh, sw.warehouse_code src_wh,
       (select count(*) from logistics.shopfloor_receipt sr where sr.goods_issue_id = gi.goods_issue_id and sr.status_code <> 'CANCELLED') receipts,
       gi.issued_at
  from logistics.goods_issue gi
  join mdm.warehouse sw on sw.warehouse_id = gi.source_warehouse_id
  left join mdm.location dl on gi.destination_type_code = 'LOCATION' and dl.location_id = gi.destination_id
  left join mdm.warehouse dw on dw.warehouse_id = dl.warehouse_id
 where gi.source_document_type_code = 'PICKING_ORDER' and gi.created_at >= timestamptz '2026-12-21 15:00:00+00'
 order by gi.issued_at;
\echo == 그 출고의 자재 요청 (도착 위치)
select r.issue_request_no, r.status_code, r.destination_location_id, l.location_code, w.warehouse_code, w.warehouse_type_code,
       sw.warehouse_code src_wh, r.work_order_id, r.created_at
  from logistics.material_issue_request r
  left join mdm.location l on l.location_id = r.destination_location_id
  left join mdm.warehouse w on w.warehouse_id = l.warehouse_id
  left join mdm.warehouse sw on sw.warehouse_id = r.source_warehouse_id
 where r.created_at >= timestamptz '2026-12-21 15:00:00+00' order by r.created_at;
\echo == 오늘 생산창고 입고 기록
select sr.* from logistics.shopfloor_receipt sr where sr.created_at >= timestamptz '2026-12-21 15:00:00+00' order by sr.created_at;
\echo == 단말 (지정 창고)
select t.terminal_id, t.terminal_code, t.status_code, t.plant_id, w.warehouse_code, w.warehouse_name, w.warehouse_type_code
  from mdm.terminal t left join mdm.warehouse w on w.warehouse_id = t.warehouse_id order by t.terminal_id;
\echo == 생산 유형 창고
select warehouse_id, warehouse_code, warehouse_name, plant_id, warehouse_type_code, is_active from mdm.warehouse
 where warehouse_type_code = 'PRODUCTION' order by plant_id, warehouse_code;
