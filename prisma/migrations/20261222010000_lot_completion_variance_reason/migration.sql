-- LOT 미달 완료 사유(결함 14 · 사용자 결정 2026-12-21). 전에는 W/O 칸(production.work_order.completion_variance_reason_code)에만
-- 적어 W/O 마감이 그 칸을 다시 쓰면(정상 마감은 빈칸) LOT 미달 사유가 사라졌다 — 공유계약 B-13 미충족(문의 043).
-- 빈칸 허용 칸 추가라 배포 중 옛 코드가 새 스키마를 봐도 괜찮다. 옛 미달 LOT 은 되살리지 않는다(W/O 칸에서 이미 덮였을 수 있다).
ALTER TABLE trace.lot ADD COLUMN completion_variance_reason_code varchar(50);

COMMENT ON COLUMN trace.lot.completion_variance_reason_code IS
    '생산 LOT 을 계획 수량에 미달로 완료할 때 고른 사유(공통코드 WORK_ORDER_COMPLETION_VARIANCE_REASON). 정상 완료·미완료는 NULL.';
