-- 빠진 색인(성능 #1395 1단계 B) — 질의는 그대로 두고 색인만 더한다. forward-only.
--
-- 표마다 맞는 색인이 없어 질의 한 번에 표 전체를 읽던 자리다.
--
-- 부분 색인으로 만들지 않는다: Prisma 는 상태 코드 같은 값을 바인드 매개변수로 보내서, 일반 계획(generic plan)에서는
-- `WHERE status_code = 'PENDING'` 같은 부분 색인을 쓸 수 없다.

-- 투입의 「살아 있음」 판정 — NOT EXISTS (… cx.corrects_consumption_id = mc.material_consumption_id).
-- W/O 마감·출고 LOT·재공 LOT·실적 정정·LOT 이력이 W/O 하나를 볼 때마다 이 표 전체를 읽었다.
CREATE INDEX ix_material_consumption_corrects
  ON production.material_consumption (corrects_consumption_id);

-- 대시보드 일별 생산량·제품군별 생산이 발생 시각 범위로 거른다.
CREATE INDEX ix_production_result_occurred_at
  ON production.production_result (occurred_at);

-- 단말 작업 건수(적치 PENDING count)와 적치 대기 LOT 의 「PENDING 지시 없음」 검사.
-- ix_putaway_open 은 조건이 completed_at IS NULL 이라 status_code 만 거는 질의가 쓰지 못한다.
CREATE INDEX ix_putaway_task_status_lot
  ON logistics.putaway_task (status_code, lot_id);

-- ERP 받기 회차마다 표마다 격리 행(FAILED · 재시도 다 씀)을 읽는다. 기존 색인은 PENDING·RETRY 부분 색인과 대상 색인뿐이다.
-- interface_code 를 앞에 두어 인터페이스 정의의 메시지 수 세기(interface_code 만)도 같이 쓴다.
CREATE INDEX ix_integration_message_interface_status
  ON integration.integration_message (interface_code, status_code);

-- 자재 LOT 라벨 수량(`material-lot-label-qty.ts`)이 LOT 마다 거는 상관 하위질의 — 조정 증감 합·수량 변경 표시·마지막 반납 수량.
-- 기존 ix_material_return_line_work_order_lot 은 lot_id 가 두 번째라 LOT 하나로 찾지 못한다.
CREATE INDEX ix_inventory_adjustment_line_lot
  ON inventory.inventory_adjustment_line (lot_id);

CREATE INDEX ix_material_return_line_lot
  ON production.material_return_line (lot_id);
