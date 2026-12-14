-- W/O 진척 화면·POP 「오늘 끝」 색인(성능 #1395 3단계 3-2a) — 질의는 그대로 두고 색인만 더한다. forward-only.

-- W/O 귀속 출고 줄(`workOrderIssueLines`)이 출고 요청을 W/O 로 거른다. W/O 목록의 행마다 두 번 나가는데 이 표 전체를 읽었다.
CREATE INDEX ix_material_issue_request_work_order
  ON logistics.material_issue_request (work_order_id);

-- 같은 조회가 출고 줄을 피킹 줄로 잇는다. 색인이 없어 출고 줄 전체를 해시로 읽었다.
CREATE INDEX ix_goods_issue_line_picking_line
  ON logistics.goods_issue_line (picking_line_id);

-- POP 「오늘 끝」(완료·마감 + updatedSince 48시간)의 건수·목록. 상태는 바인드 매개변수라 부분 색인 대신 수정 시각만 건다.
CREATE INDEX ix_work_order_updated_at
  ON production.work_order (updated_at);
