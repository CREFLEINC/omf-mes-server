-- 목록의 정렬 순서와 같은 색인 — 없으면 한 쪽을 보려고 표 전체를 읽어 정렬한다. 표와 값은 바꾸지 않는다.
-- 1년 치 시험 DB 에서 하나 만드는 데 1.5초 안이다(그동안 그 표에 쓰는 요청은 기다린다).

-- LOT 목록 — 최근 등록한 LOT 부터.
CREATE INDEX ix_lot_recent ON trace.lot (created_at DESC, lot_id DESC);
-- 적치 지시 목록 — 급한 순. ix_putaway_open 은 끝나지 않은 것만 담아 전체 목록이 타지 못한다.
CREATE INDEX ix_putaway_task_priority ON logistics.putaway_task (priority_no, putaway_task_id);
