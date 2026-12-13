-- 재고 거래·감사 기록을 월별 칸으로 나눈다(성능 #1395 2단계 2-2a). 지금은 DEFAULT 칸 하나라 날짜로 걸러도 칸을 가려 읽지 못한다.
-- 칸: 옛 기록(~2026-10-01) · 2026-10 부터 월별 · 실행한 달 기준 3달 앞까지 · DEFAULT(먼 미래 날짜도 쓰기가 실패하지 않게 남긴다).
-- 행이 든 DEFAULT 와 범위가 겹치는 칸은 만들 수 없어서 DEFAULT 를 떼어 내고 새 칸에 옮겨 담는다.
-- ⚠ 한 트랜잭션 안에서 네 표(재고 거래·거래 줄·W/O 마감 조정·감사 기록)를 잠근다 — 끝날 때까지 재고 게시·감사 기록 쓰기가 기다린다.

SET LOCAL lock_timeout = '5s';

-- 빠진 월별 칸(<표>_pYYYYMM)을 from_month(없으면 이번 달)부터 months_ahead 달 뒤까지 만들고 만든 수를 돌려준다.
-- 경계는 UTC 달 첫날. 그 달 행이 이미 DEFAULT 에 있으면 칸을 만들 수 없어 경고만 내고 건너뛴다 — 새벽 작업이 멈추지 않게.
CREATE FUNCTION app.ensure_month_partitions(parent regclass, months_ahead int, from_month date DEFAULT NULL)
RETURNS integer LANGUAGE plpgsql AS $$
DECLARE
  key_name text; is_date boolean; default_part regclass; schema_name text; table_name text;
  this_month date := date_trunc('month', now() AT TIME ZONE 'UTC')::date;
  month_start date := date_trunc('month', coalesce(from_month, this_month))::date;
  suffix text; lo text; hi text; part text; busy boolean; created integer := 0;
BEGIN
  SELECT a.attname, a.atttypid = 'date'::regtype, nullif(p.partdefid, 0)::regclass, n.nspname, c.relname
    INTO key_name, is_date, default_part, schema_name, table_name
    FROM pg_partitioned_table p JOIN pg_class c ON c.oid = p.partrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = p.partrelid AND a.attnum = p.partattrs[0]
   WHERE p.partrelid = parent;
  -- timestamptz 경계는 오프셋을 글자로 붙인다 — 세션 시간대가 달라도 같은 값이 된다.
  suffix := CASE WHEN is_date THEN '' ELSE ' 00:00+00' END;
  WHILE month_start <= this_month + make_interval(months => months_ahead) LOOP
    part := format('%s_p%s', table_name, to_char(month_start, 'YYYYMM'));
    lo := to_char(month_start, 'YYYY-MM-DD') || suffix;
    hi := to_char(month_start + interval '1 month', 'YYYY-MM-DD') || suffix;
    IF to_regclass(format('%I.%I', schema_name, part)) IS NULL THEN
      busy := false;
      IF default_part IS NOT NULL THEN
        EXECUTE format('SELECT EXISTS (SELECT 1 FROM %s WHERE %I >= %L AND %I < %L)', default_part, key_name, lo, key_name, hi) INTO busy;
      END IF;
      IF busy THEN
        RAISE WARNING '% 칸을 만들지 않음 — 그 달 행이 DEFAULT(%)에 있다', part, default_part;
      ELSE
        EXECUTE format('CREATE TABLE %I.%I PARTITION OF %s FOR VALUES FROM (%L) TO (%L)', schema_name, part, parent, lo, hi);
        created := created + 1;
      END IF;
    END IF;
    month_start := (month_start + interval '1 month')::date;
  END LOOP;
  RETURN created;
END $$;

-- FK 가 가리키면 DEFAULT 를 뗄 수 없다. 옮겨 담은 뒤 같은 정의로 다시 건다.
ALTER TABLE inventory.inventory_transaction_line DROP CONSTRAINT fk_inventory_transaction_line_header;
ALTER TABLE production.work_order_close_adjustment DROP CONSTRAINT fk_wo_close_adjustment_posting;
ALTER TABLE inventory.inventory_transaction DROP CONSTRAINT fk_inventory_transaction_reversal;
ALTER TABLE inventory.inventory_transaction DETACH PARTITION inventory.inventory_transaction_default;
ALTER TABLE inventory.inventory_transaction_default RENAME TO inventory_transaction_old;
ALTER TABLE audit.audit_event DETACH PARTITION audit.audit_event_default;
ALTER TABLE audit.audit_event_default RENAME TO audit_event_old;
-- 떼어 낸 칸의 색인이 …_default_pkey 같은 이름을 쥐고 있다 — 새 DEFAULT 칸이 같은 이름을 받게 비켜 둔다.
DO $$ DECLARE ix regclass; BEGIN
  FOR ix IN SELECT indexrelid::regclass FROM pg_index WHERE indrelid IN ('inventory.inventory_transaction_old'::regclass, 'audit.audit_event_old'::regclass) LOOP
    EXECUTE format('ALTER INDEX %s RENAME TO %I', ix, 'old_' || ix::oid);
  END LOOP;
END $$;

CREATE TABLE inventory.inventory_transaction_hist PARTITION OF inventory.inventory_transaction FOR VALUES FROM (MINVALUE) TO ('2026-10-01');
CREATE TABLE audit.audit_event_hist PARTITION OF audit.audit_event FOR VALUES FROM (MINVALUE) TO ('2026-10-01 00:00+00');
SELECT app.ensure_month_partitions('inventory.inventory_transaction', 3, '2026-10-01');
SELECT app.ensure_month_partitions('audit.audit_event', 3, '2026-10-01');
CREATE TABLE inventory.inventory_transaction_default PARTITION OF inventory.inventory_transaction DEFAULT;
CREATE TABLE audit.audit_event_default PARTITION OF audit.audit_event DEFAULT;

INSERT INTO inventory.inventory_transaction OVERRIDING SYSTEM VALUE SELECT * FROM inventory.inventory_transaction_old;
INSERT INTO audit.audit_event OVERRIDING SYSTEM VALUE SELECT * FROM audit.audit_event_old;
-- DROP 은 행 트리거(원장 고치기 막기)를 부르지 않는다.
DROP TABLE inventory.inventory_transaction_old;
DROP TABLE audit.audit_event_old;

ALTER TABLE inventory.inventory_transaction ADD CONSTRAINT fk_inventory_transaction_reversal FOREIGN KEY
  (reversal_of_transaction_id, reversal_of_business_date) REFERENCES inventory.inventory_transaction (inventory_transaction_id, business_date);
ALTER TABLE inventory.inventory_transaction_line ADD CONSTRAINT fk_inventory_transaction_line_header FOREIGN KEY
  (inventory_transaction_id, business_date) REFERENCES inventory.inventory_transaction (inventory_transaction_id, business_date);
ALTER TABLE production.work_order_close_adjustment ADD CONSTRAINT fk_wo_close_adjustment_posting FOREIGN KEY
  (inventory_transaction_id, posting_business_date) REFERENCES inventory.inventory_transaction (inventory_transaction_id, business_date);

-- 자동 통계는 분할 부모를 다루지 않는다 — 새 칸 통계가 없으면 배포 직후 계획이 틀어진다.
ANALYZE inventory.inventory_transaction;
ANALYZE audit.audit_event;
