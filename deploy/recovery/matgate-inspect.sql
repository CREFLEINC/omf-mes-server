\pset format unaligned
\echo == pending tasks by warehouse now
select w.warehouse_code, w.warehouse_type_code, count(*), max(p.created_at)
from logistics.putaway_task p join mdm.location l on l.location_id=p.from_location_id join mdm.warehouse w on w.warehouse_id=l.warehouse_id
where p.status_code='PENDING' group by 1,2;
\echo == status changes today
select p.status_code, w.warehouse_code, count(*) from logistics.putaway_task p join mdm.location l on l.location_id=p.from_location_id join mdm.warehouse w on w.warehouse_id=l.warehouse_id
where p.updated_at > now() - interval '1 day' group by 1,2;
\echo == warehouse types
select warehouse_code, warehouse_type_code from mdm.warehouse order by 1;
