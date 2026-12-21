-- 취소된 W/O 에 남은 공정 검사(PQC) 의뢰를 취소한다(결함 15 · 사용자 결정 2026-12-22).
-- 전에는 W/O 를 취소해도 의뢰가 대기·진행·생략으로 남아 검사 대기 목록·대시보드에 보였다. 이제 W/O 취소가 같은 트랜잭션에서 취소한다.
-- 확정까지 끝난 의뢰(COMPLETED)는 검사 기록이라 그대로 둔다.
UPDATE quality.inspection_request r
   SET status_code = 'CANCELLED', version_no = r.version_no + 1
  FROM production.work_order w
 WHERE w.work_order_id = r.work_order_id
   AND w.status_code = 'CANCELLED'
   AND r.inspection_type_code = 'PQC'
   AND r.status_code IN ('REQUESTED', 'IN_PROGRESS', 'SKIPPED');
