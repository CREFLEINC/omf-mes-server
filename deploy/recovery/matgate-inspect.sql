\pset format unaligned
\echo == LINK
SELECT production_result_id, corrects_production_result_id, correct_reason_code, good_qty, defect_qty
  FROM production.production_result WHERE production_result_id IN (108,109);
\echo == ACTIVE_SUM
SELECT COALESCE(SUM(pr.good_qty),0) good, COALESCE(SUM(pr.defect_qty),0) defect, COUNT(*) n
  FROM production.production_result pr JOIN production.work_order wo ON wo.work_order_id = pr.work_order_id
 WHERE wo.work_order_no = 'WO-20261224-0001'
   AND NOT EXISTS (SELECT 1 FROM production.production_result c WHERE c.corrects_production_result_id = pr.production_result_id);
