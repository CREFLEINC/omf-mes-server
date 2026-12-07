-- 실사 줄을 «서버가» 마지막으로 다시 센 시각(omf-all-around#451). 반영된 조정이 그 줄의 차이를 끝냈는지
-- (센 뒤 반영인지)를 조정 헤더 updated_at(서버 시각)과 견줄 때 쓴다 — counted_at 은 단말이 보낸 업무 시각이라
-- 시계가 다르고 초 단위로 잘려 와 견줄 수 없다.
--
-- ⚠ 공용 set_updated_at 트리거를 «달지 않는다» — 사유만 고치거나 장부(system_qty)만 다시 맞춘 쓰기에서 시각이
--    오르면, 이미 반영된 조정이 «센 뒤가 아닌» 것으로 보여 같은 차이가 다시 조정된다. 서버가 수량 · 계수 시각이
--    바뀐 저장(미실사로 되돌림 포함)에서만 clock_timestamp() 로 쓴다. 새 줄은 기본값이 그 시각이다.
-- 기존 줄은 counted_at 으로 채운다 — 지금 판정(조정 updated_at >= counted_at)이 그대로 이어진다.
-- 하위 호환: 옛 코드는 이 칸을 모르고 INSERT 하면 기본값이 들어간다.
ALTER TABLE inventory.inventory_count_line ADD COLUMN updated_at timestamptz(6);

UPDATE inventory.inventory_count_line SET updated_at = counted_at;

ALTER TABLE inventory.inventory_count_line
    ALTER COLUMN updated_at SET DEFAULT clock_timestamp(),
    ALTER COLUMN updated_at SET NOT NULL;

COMMENT ON COLUMN inventory.inventory_count_line.updated_at IS
    '서버가 이 줄을 마지막으로 다시 센 시각(수량 · 계수 시각이 바뀐 저장). 사유만 고치거나 장부만 다시 맞춘 쓰기에서는 오르지 않는다(트리거 없음). 반영된 조정이 센 뒤인지 견주는 기준(omf-all-around#451).';
