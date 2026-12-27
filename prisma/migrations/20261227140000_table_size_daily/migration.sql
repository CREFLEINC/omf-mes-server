-- 표마다 크기와 줄 수를 새벽 유지 작업이 하루 한 번 적는다. 어느 표가 얼마나 빨리 자라는지 본다. 표를 더하기만 한다.
CREATE TABLE app.table_size_daily (
  measured_at timestamptz  NOT NULL,
  table_name  varchar(150) NOT NULL,
  total_bytes bigint       NOT NULL,
  live_rows   bigint       NOT NULL,
  dead_rows   bigint       NOT NULL,
  CONSTRAINT table_size_daily_pkey PRIMARY KEY (measured_at, table_name)
);

COMMENT ON TABLE app.table_size_daily IS '표 크기 기록(색인 포함). 월별 칸은 부모 표로 합친다. 400일 보관.';
COMMENT ON COLUMN app.table_size_daily.live_rows IS 'postgres 통계의 어림값.';
