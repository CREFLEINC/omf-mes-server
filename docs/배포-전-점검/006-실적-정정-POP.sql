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
--    배분은 «배분 행을 가진 가장 가까운 조상»의 것이다(옛 정정본이 여러 단이어도).
WITH RECURSIVE leaf AS (
  SELECT pr.production_result_id, pr.work_order_id, pr.production_result_no, pr.good_qty
    FROM production.production_result pr
   WHERE pr.corrects_production_result_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM production.production_result_lot_allocation x WHERE x.production_result_id = pr.production_result_id)
     AND NOT EXISTS (SELECT 1 FROM production.production_result c WHERE c.corrects_production_result_id = pr.production_result_id)
), up AS (
  SELECT l.production_result_id AS leaf_id, p.production_result_id AS ancestor_id, p.corrects_production_result_id, 1 AS depth,
         EXISTS (SELECT 1 FROM production.production_result_lot_allocation a WHERE a.production_result_id = p.production_result_id) AS allocated
    FROM leaf l
    JOIN production.production_result s ON s.production_result_id = l.production_result_id
    JOIN production.production_result p ON p.production_result_id = s.corrects_production_result_id
  UNION ALL
  SELECT u.leaf_id, p.production_result_id, p.corrects_production_result_id, u.depth + 1,
         EXISTS (SELECT 1 FROM production.production_result_lot_allocation a WHERE a.production_result_id = p.production_result_id)
    FROM up u
    JOIN production.production_result p ON p.production_result_id = u.corrects_production_result_id
   WHERE NOT u.allocated
), origin AS (
  SELECT DISTINCT ON (u.leaf_id) u.leaf_id, u.ancestor_id
    FROM up u WHERE u.allocated
   ORDER BY u.leaf_id, u.depth
)
SELECT wo.work_order_no, wo.status_code AS work_order_status, l.production_result_no, src.good_qty AS origin_good_qty,
       l.good_qty AS corrected_good_qty, lt.lot_no, a.allocated_qty AS lot_allocated_qty
  FROM leaf l
  JOIN origin o ON o.leaf_id = l.production_result_id
  JOIN production.production_result src ON src.production_result_id = o.ancestor_id
  JOIN production.work_order wo ON wo.work_order_id = l.work_order_id
  JOIN production.production_result_lot_allocation a ON a.production_result_id = o.ancestor_id
  JOIN trace.lot lt ON lt.lot_id = a.lot_id
 WHERE l.good_qty <> src.good_qty
 ORDER BY wo.work_order_no, l.production_result_no;

-- ④ LOT 배분 합이 양품과 다른 최신 실적 수 — 양품을 바꾸는 정정은 정정 양품 «전부»를 배분하므로 이 실적들은 정정하면 LOT 수량이
--    배분 합이 아니라 정정 양품을 따른다. 있으면 그때 처리를 다시 정한다. W/O 상태별.
SELECT wo.status_code AS work_order_status, count(*) AS allocation_differs_results
  FROM production.production_result pr
  JOIN production.work_order wo ON wo.work_order_id = pr.work_order_id
 WHERE NOT EXISTS (SELECT 1 FROM production.production_result c WHERE c.corrects_production_result_id = pr.production_result_id)
   AND EXISTS (SELECT 1 FROM production.production_result_lot_allocation a WHERE a.production_result_id = pr.production_result_id)
   AND (SELECT SUM(a.allocated_qty) FROM production.production_result_lot_allocation a
         WHERE a.production_result_id = pr.production_result_id) <> pr.good_qty
 GROUP BY wo.status_code
 ORDER BY 1;

-- ⑤ 정정 사유 그룹에 이미 있던 값 — 마이그레이션이 그룹을 시스템 코드로 바꾸고 5값을 넣는다(ON CONFLICT DO NOTHING).
--    5값이 이미 있으면 옛 이름이 그대로 남는다 — expected_name 과 다르면 이름을 맞출지 정한다. 5값 밖의 값(고객이 넣은 값)은
--    서버 대조는 통과하지만 시스템 코드라 화면에서 고치거나 끌 수 없다 — 쓸지 정한다. 그 값을 쓴 정정본 수도 함께 본다.
SELECT cv.code, cv.code_name, cv.name_vi, cv.is_active, e.expected_name,
       CASE WHEN e.code IS NULL THEN 'CUSTOMER' WHEN cv.code_name <> e.expected_name THEN 'NAME_DIFFERS' ELSE 'OK' END AS check_result,
       (SELECT count(*) FROM production.production_result pr WHERE pr.correct_reason_code = cv.code) AS used_by_corrections
  FROM mdm.code_value cv
  JOIN mdm.code_group cg ON cg.code_group_id = cv.code_group_id
  LEFT JOIN (VALUES ('MISENTRY', '오기입'), ('ACTUAL_QTY_DIFF', '실수량 차이'), ('REJUDGE', '양품·불량 재판정'),
                    ('DUPLICATE_ENTRY', '중복 입력'), ('OTHER', '기타')) AS e(code, expected_name) ON e.code = cv.code
 WHERE cg.group_code = 'PRODUCTION_RESULT_CORRECT_REASON'
 ORDER BY cv.display_order, cv.code;
