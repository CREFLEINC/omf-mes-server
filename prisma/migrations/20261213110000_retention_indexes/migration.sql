-- 보관 정리용 색인(성능 #1395 2단계 2-1a) — 새벽 정리 작업(2-1b)이 지울 행을 찾고, 지울 때 FK 검사가 자식 표 전체를 읽지 않게 한다.
-- forward-only — 색인만 더한다.

-- 받기 기록 정리 — 받기(INBOUND) 중 끝난 것(DONE·CANCELLED)을 끝난 시각으로 90일 넘게 고른다. 보내기는 지우지 않는다.
-- 부분 색인은 Prisma schema 에 적을 수 없어 여기에만 둔다(ix_integration_message_outbound_pending 와 같다).
-- 정리 질의는 상태 값을 SQL 리터럴로 쓰므로 일반 계획(generic plan)에서도 이 색인을 쓴다.
CREATE INDEX ix_integration_message_inbound_finished
  ON integration.integration_message (completed_at)
  WHERE direction_code = 'INBOUND' AND status_code IN ('DONE', 'CANCELLED');

-- 연동 메시지를 지울 때 FK(NO ACTION) 검사가 이 칸으로 자식 행을 찾는다. 나머지 두 자식(erp_outbound_row·record_provenance)은 색인이 있다.
CREATE INDEX ix_production_order_ack_message
  ON production.production_order_acknowledgement (integration_message_id);

-- 알림 정리 — 만든 지 180일 넘은 이벤트. 자식(notification·zalo_delivery)은 unique 앞머리가 notification_event_id 라 따로 두지 않는다.
CREATE INDEX ix_notification_event_created
  ON app.notification_event (created_at);
