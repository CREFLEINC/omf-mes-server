-- 실적 수량 정정 POP 전환 운영 배포 전 점검 — 옛 정정본 · 미결 정정 승인 요청.
-- ⚠ 읽기 전용이다(SELECT 만). 운영 DB 에서 «마이그레이션 `20261203100000_result_correction_allocation` 을 적용하기 전에» 돌린다.
--
-- 배경: 새 서버는 정정본마다 LOT 배분 행을 쓰고, LOT 수량은 정정 체인에서 «배분 행을 가진 가장 늦은 실적»의 배분만 센다.
-- 배포 전 정정본은 배분 행이 없어 가장 가까운 조상(원본)의 배분으로 읽힌다 — 정정이 LOT 수량에 반영되지 않았던 옛 동작 그대로다.
-- 수량을 바꾼 옛 정정본이 있으면 그 LOT 의 LOT 수량·라벨 수량은 배포 뒤에도 옛 값이다(③ 으로 대상을 본다).
-- 실적 정정 승인(PRODUCTION_RESULT_CORRECT)이 없어져 미결 요청은 아무 일도 하지 않고 최종 마감도 막지 않는다 — 결재함에서 반려로 정리한다.

-- ① 옛 정정본(배분 행 없음) 수 — W/O 상태별.
SELECT wo.status_code AS work_order_status,
       (wo.closed_at IS NOT NULL) AS closed,
       count(*) AS legacy_corrections,
       count(*) FILTER (WHERE pr.good_qty <> src.good_qty) AS good_qty_changed
  FROM production.production_result pr
  JOIN production.production_result src ON src.production_result_id = pr.corrects_production_result_id
  JOIN production.work_order wo ON wo.work_order_id = pr.work_order_id
 WHERE pr.corrects_production_result_id IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM production.production_result_lot_allocation a WHERE a.production_result_id = pr.production_result_id)
 GROUP BY wo.status_code, (wo.closed_at IS NOT NULL)
 ORDER BY 1, 2;

-- ② 미결 실적 정정 승인 요청 수 — 0 이 아니면 배포 전에 결재함에서 반려하거나 배포 뒤 반려로 정리한다.
SELECT ar.status_code, count(*) AS requests
  FROM app.approval_request ar
 WHERE ar.approval_type_code = 'PRODUCTION_RESULT_CORRECT'
   AND ar.status_code = 'PENDING'
 GROUP BY ar.status_code;

-- ③ 양품을 바꾼 옛 정정본이 잎(최신)인 실적과 그 LOT — 배포 뒤에도 LOT 수량이 정정 전 값으로 남는 자리.
SELECT wo.work_order_no, wo.status_code AS work_order_status, pr.production_result_no, src.good_qty AS original_good_qty,
       pr.good_qty AS corrected_good_qty, l.lot_no, a.allocated_qty AS lot_allocated_qty
  FROM production.production_result pr
  JOIN production.production_result src ON src.production_result_id = pr.corrects_production_result_id
  JOIN production.work_order wo ON wo.work_order_id = pr.work_order_id
  LEFT JOIN production.production_result_lot_allocation a ON a.production_result_id = src.production_result_id
  LEFT JOIN trace.lot l ON l.lot_id = a.lot_id
 WHERE pr.good_qty <> src.good_qty
   AND NOT EXISTS (SELECT 1 FROM production.production_result_lot_allocation x WHERE x.production_result_id = pr.production_result_id)
   AND NOT EXISTS (SELECT 1 FROM production.production_result c WHERE c.corrects_production_result_id = pr.production_result_id)
 ORDER BY wo.work_order_no, pr.production_result_no;
