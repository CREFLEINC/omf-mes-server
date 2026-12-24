\pset pager off
\echo == 1. 자재 확보 확인을 켠 공정
SELECT process_id, process_code, process_name, process_type_code, material_ready_required, updated_at
FROM mdm.process ORDER BY material_ready_required DESC, process_code;

\echo == 2. 최근 실적 30건(KST 12-23 이후)과 그 W/O 의 확인 조건
SELECT pr.production_result_id, pr.recorded_at AT TIME ZONE 'Asia/Seoul' AS recorded_kst, pr.result_source_code, pr.terminal_id,
       pr.good_qty, pr.defect_qty, wo.work_order_id, wo.work_order_no, wo.work_order_type_code, wo.status_code AS wo_status,
       p.process_code, p.material_ready_required AS gate_on, ro.material_input_managed AS scan_on,
       pp.bom_id, pp.created_automatically AS tracking_linked
FROM production.production_result pr
JOIN production.work_order wo ON wo.work_order_id = pr.work_order_id
JOIN planning.routing_operation ro ON ro.routing_operation_id = wo.routing_operation_id
JOIN mdm.process p ON p.process_id = ro.process_id
LEFT JOIN planning.production_plan pp ON pp.production_plan_id = wo.production_plan_id
WHERE pr.recorded_at >= '2026-12-22 15:00:00+00'
ORDER BY pr.production_result_id DESC LIMIT 30;

\echo == 3. 그 W/O 들의 이 공정 BOM 구성품 수(배포 · 기대 소모와 같은 조건)
WITH w AS (
  SELECT DISTINCT wo.work_order_id, wo.work_order_no, wo.work_order_type_code, pp.bom_id, ro.operation_seq, ro.process_id, r.item_id
  FROM production.production_result pr
  JOIN production.work_order wo ON wo.work_order_id = pr.work_order_id
  JOIN planning.routing_operation ro ON ro.routing_operation_id = wo.routing_operation_id
  JOIN planning.routing r ON r.routing_id = ro.routing_id
  LEFT JOIN planning.production_plan pp ON pp.production_plan_id = wo.production_plan_id
  WHERE pr.recorded_at >= '2026-12-22 15:00:00+00'
)
SELECT w.work_order_no, w.work_order_type_code, w.bom_id,
       (SELECT count(*) FROM planning.bom_component bc WHERE bc.bom_id = w.bom_id) AS bom_all,
       (SELECT count(*) FROM planning.bom_component bc JOIN planning.routing_operation cro ON cro.routing_operation_id = bc.routing_operation_id
          JOIN planning.routing cr ON cr.routing_id = cro.routing_id
        WHERE bc.bom_id = w.bom_id AND bc.required_qty > 0 AND cro.operation_seq = w.operation_seq AND cro.process_id = w.process_id AND cr.item_id = w.item_id) AS bom_this_op,
       (SELECT count(*) FROM planning.bom_component bc WHERE bc.bom_id = w.bom_id AND bc.routing_operation_id IS NULL) AS bom_no_op
FROM w ORDER BY w.work_order_no;
