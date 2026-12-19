\set ON_ERROR_STOP on
SELECT current_database(), inet_server_addr();
SELECT migration_name,started_at,finished_at,rolled_back_at,applied_steps_count,left(logs,1500) AS error FROM public._prisma_migrations WHERE migration_name='20261216120000_process_plant';
SELECT column_name FROM information_schema.columns WHERE table_schema='mdm' AND table_name='process';
SELECT * FROM mdm.process ORDER BY process_id;
SELECT plant_id,plant_code,plant_name FROM mdm.plant ORDER BY plant_id;
SELECT 'equipment' AS source,p.process_code,x.plant_id,pl.plant_code,count(*) FROM mdm.equipment x JOIN mdm.process p USING(process_id) JOIN mdm.plant pl ON pl.plant_id=x.plant_id GROUP BY 2,3,4
UNION ALL SELECT 'item_resource_map',p.process_code,x.plant_id,pl.plant_code,count(*) FROM mdm.item_resource_map x JOIN mdm.process p USING(process_id) JOIN mdm.plant pl ON pl.plant_id=x.plant_id GROUP BY 2,3,4
UNION ALL SELECT 'operation_policy',p.process_code,x.plant_id,pl.plant_code,count(*) FROM app.operation_policy x JOIN mdm.process p USING(process_id) JOIN mdm.plant pl ON pl.plant_id=x.plant_id GROUP BY 2,3,4
UNION ALL SELECT 'terminal_process',p.process_code,x.plant_id,pl.plant_code,count(*) FROM mdm.terminal_process tp JOIN mdm.terminal x USING(terminal_id) JOIN mdm.process p USING(process_id) JOIN mdm.plant pl ON pl.plant_id=x.plant_id WHERE NOT x.is_any_process GROUP BY 2,3,4 ORDER BY 2,1,3;
SELECT conrelid::regclass, pg_get_constraintdef(oid) FROM pg_constraint WHERE confrelid='mdm.process'::regclass AND contype='f';
SELECT conname,pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid='mdm.process'::regclass;
SELECT equipment_id,equipment_code,plant_id,process_id,production_line_id,created_at,updated_at,created_by,updated_by FROM mdm.equipment WHERE process_id IN (3,4) ORDER BY plant_id,equipment_id;
DO $$ DECLARE f record; n bigint; BEGIN
FOR f IN SELECT conrelid::regclass AS tbl,a.attname AS col FROM pg_constraint c JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=c.conkey[1] WHERE confrelid='mdm.process'::regclass AND contype='f' LOOP
EXECUTE format('SELECT count(*) FROM %s WHERE %I IN (3,4)', f.tbl,f.col) INTO n;
RAISE NOTICE 'REFERENCE % % count=%', f.tbl,f.col,n;
END LOOP; END $$;
SELECT table_schema,table_name,column_name FROM information_schema.columns WHERE (table_schema,table_name) IN (('planning','routing_operation'),('planning','routing'),('planning','bom_component'),('planning','bom'),('production','material_consumption'),('mdm','worker_qualification'),('quality','inspection_plan'),('quality','defect_record')) AND (column_name LIKE '%\_id' ESCAPE '\' OR column_name='process_code') ORDER BY 1,2,3;
