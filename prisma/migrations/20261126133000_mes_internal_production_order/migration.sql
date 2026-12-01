ALTER TABLE planning.production_order
  ADD COLUMN is_mes_internal boolean NOT NULL DEFAULT false,
  ADD COLUMN linked_internal_order_id bigint UNIQUE REFERENCES planning.production_order(production_order_id),
  ADD COLUMN erp_linked_at timestamptz;
CREATE SEQUENCE planning.mes_production_order_no_seq;
