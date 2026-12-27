-- 공급사·품목의 마지막 라벨 발행 시각을 그 공급사·품목의 LOT 에서만 찾는다(POP LOT 라벨 · P/O 줄 · 성능 계획 4-1).
CREATE INDEX ix_inbound_lot_supplier_item ON trace.inbound_lot (supplier_id, item_id);
CREATE INDEX ix_material_lot_batch_supplier_item ON trace.material_lot_batch (supplier_id, item_id);
