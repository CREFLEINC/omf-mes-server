SELECT l.location_code, l.location_name, l.system_role_code, w.warehouse_code, w.warehouse_type_code, w.location_managed
  FROM mdm.location l JOIN mdm.warehouse w ON w.warehouse_id = l.warehouse_id
 WHERE l.location_code IN ('52QD-Z01','EN6E-Z01-R001') OR (l.system_role_code IS NOT NULL AND w.warehouse_code IN ('WH21','WH22'));
