-- 단말 하나에 창고 여러 개(사용자 결정 2026-12-25) — 작업자가 기기에서 작업 창고를 골라 일한다.
-- 하위 호환: 표를 더하기만 한다. 기본 창고는 mdm.terminal.warehouse_id 에 그대로 두고 여기에는 «나머지»만 넣는다 —
-- 그래서 옮길 자료가 없고, 블루-그린 전환 중 옛 코드가 기본 창고를 바꿔도 두 자리가 어긋나지 않는다.
CREATE TABLE mdm.terminal_extra_warehouse (
    terminal_id bigint NOT NULL REFERENCES mdm.terminal(terminal_id),
    warehouse_id bigint NOT NULL REFERENCES mdm.warehouse(warehouse_id),
    created_at timestamptz(6) NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (terminal_id, warehouse_id)
);
CREATE INDEX ix_terminal_extra_warehouse_warehouse ON mdm.terminal_extra_warehouse (warehouse_id);

COMMENT ON TABLE mdm.terminal_extra_warehouse IS
  '단말에 지정된 창고 가운데 기본 창고(mdm.terminal.warehouse_id)를 뺀 나머지. 기본 창고가 비었으면 이 표의 줄은 보지 않는다.';
COMMENT ON COLUMN mdm.terminal.warehouse_id IS
  '단말의 기본 창고(POP·모바일). 같은 공장 창고만. 비우면 공장 전체 작업을 본다. 나머지 지정 창고는 mdm.terminal_extra_warehouse.';
