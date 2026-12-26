\pset format unaligned
\echo == terminals
select t.terminal_code, t.terminal_type_code, t.status_code, t.is_active, t.warehouse_id, w.warehouse_code, w.warehouse_name
from mdm.terminal t left join mdm.warehouse w on w.warehouse_id=t.warehouse_id
where t.terminal_type_code not ilike '%POP%' order by t.terminal_code;
\echo == pending task warehouses
select w.warehouse_code, w.warehouse_name, w.warehouse_type_code, count(*)
from logistics.putaway_task p join mdm.location l on l.location_id=p.from_location_id join mdm.warehouse w on w.warehouse_id=l.warehouse_id
where p.status_code='PENDING' group by 1,2,3;
