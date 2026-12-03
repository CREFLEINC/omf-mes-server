-- 포장(HU) · 출하 단위 · 포장 라벨 · 납품 라벨 폐지 ⑤ — 사용 제거(#1240~#1249)가 배포된 다음 릴리스에서 표와 칸을 지운다.

-- 남은 HU · 출하 단위 자료가 있으면 지우지 않고 멈춘다 — 배포가 실패하는 편이 자료를 잃는 것보다 낫다.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM inventory.handling_unit)
     OR EXISTS (SELECT 1 FROM inventory.handling_unit_content)
     OR EXISTS (SELECT 1 FROM inventory.handling_unit_reconfiguration)
     OR EXISTS (SELECT 1 FROM inventory.handling_unit_reconfiguration_line)
     OR EXISTS (SELECT 1 FROM inventory.handling_unit_repack_event)
     OR EXISTS (SELECT 1 FROM inventory.handling_unit_repack_event_line)
     OR EXISTS (SELECT 1 FROM logistics.shipping_unit)
     OR EXISTS (SELECT 1 FROM logistics.shipping_unit_handling_unit)
     OR EXISTS (SELECT 1 FROM inventory.inventory_transaction_line WHERE handling_unit_id IS NOT NULL)
     OR EXISTS (SELECT 1 FROM logistics.shipment_lot_allocation WHERE handling_unit_id IS NOT NULL OR delivery_label_no IS NOT NULL)
     OR EXISTS (SELECT 1 FROM logistics.stock_transfer_line WHERE handling_unit_id IS NOT NULL)
  THEN
    RAISE EXCEPTION '포장(HU)·출하 단위 자료가 남아 있어 표를 지우지 않는다 — 자료를 확인한 뒤 다시 배포한다';
  END IF;
END $$;

-- 발행 이력 조회는 모르는 문서·대상 유형을 500 으로 막는다.
DELETE FROM app.document_issue_log
 WHERE document_type_code IN ('PACKING_LABEL', 'DELIVERY_LABEL')
    OR target_type_code IN ('HANDLING_UNIT', 'SHIPPING_UNIT', 'SHIPMENT_LOT_ALLOCATION');

UPDATE app.terminal_printer
   SET supported_document_type_codes =
         array_remove(array_remove(supported_document_type_codes, 'PACKING_LABEL'), 'DELIVERY_LABEL')
 WHERE supported_document_type_codes && ARRAY['PACKING_LABEL', 'DELIVERY_LABEL']::varchar(40)[];

ALTER TABLE app.terminal_printer DROP CONSTRAINT ck_terminal_printer_document_types;
ALTER TABLE app.terminal_printer ADD CONSTRAINT ck_terminal_printer_document_types CHECK (
  supported_document_type_codes <@ ARRAY[
    'MATERIAL_LOT_LABEL', 'GOODS_ISSUE_QR', 'PRODUCTION_LOT_LABEL', 'IDENTIFICATION_TAG',
    'CERTIFICATE_OF_ANALYSIS', 'TOOL_LABEL', 'LOCATION_LABEL'
  ]::varchar(40)[]
);

-- 출하 포장 인계 알림(#1243 에서 없앰)의 설정 · Zalo 템플릿. 지난 알림 기록은 남긴다.
DELETE FROM app.handover_alert_recipient r
 USING app.handover_alert_setting s
 WHERE r.handover_alert_setting_id = s.handover_alert_setting_id
   AND s.alert_type_code = 'SHIPMENT_PACKING_REQUESTED';
DELETE FROM app.handover_alert_setting WHERE alert_type_code = 'SHIPMENT_PACKING_REQUESTED';
DELETE FROM app.zalo_template WHERE event_type_code = 'SHIPMENT_PACKING_REQUESTED';

DELETE FROM app.numbering_counter c
 USING app.numbering_rule r
 WHERE c.numbering_rule_id = r.numbering_rule_id
   AND r.document_type_code IN ('HANDLING_UNIT', 'SHIPPING_UNIT');
DELETE FROM app.numbering_rule WHERE document_type_code IN ('HANDLING_UNIT', 'SHIPPING_UNIT');

DELETE FROM mdm.code_value v
 USING mdm.code_group g
 WHERE v.code_group_id = g.code_group_id
   AND g.group_code IN ('HANDLING_UNIT_TYPE', 'SHIPPING_UNIT_TYPE');
DELETE FROM mdm.code_group WHERE group_code IN ('HANDLING_UNIT_TYPE', 'SHIPPING_UNIT_TYPE');

-- 폐지한 화면 권한(포장 P-04-01 · 납품 라벨 재발행 P-04-02 · 재구성 라벨 P-04-04 · 출하 단위 P-04-05 · HU 재구성 M-04-03)의 부여.
DELETE FROM app.role_permission WHERE permission_code IN ('P-04-01', 'P-04-02', 'P-04-04', 'P-04-05', 'M-04-03');

-- 배분 고유 색인이 COALESCE(handling_unit_id, 0) 를 품고 있어 칸과 함께 사라진다 — 출하 라인 · LOT 로 다시 건다.
ALTER TABLE inventory.inventory_transaction_line DROP COLUMN handling_unit_id;
ALTER TABLE logistics.stock_transfer_line DROP COLUMN handling_unit_id;
ALTER TABLE logistics.shipment_lot_allocation DROP COLUMN handling_unit_id;
ALTER TABLE logistics.shipment_lot_allocation DROP COLUMN delivery_label_no;
CREATE UNIQUE INDEX uq_shipment_lot_allocation ON logistics.shipment_lot_allocation (shipment_line_id, lot_id);

DROP TABLE logistics.shipping_unit_handling_unit;
DROP TABLE logistics.shipping_unit;
DROP TABLE inventory.handling_unit_repack_event_line;
DROP TABLE inventory.handling_unit_repack_event;
DROP TABLE inventory.handling_unit_reconfiguration_line;
DROP TABLE inventory.handling_unit_reconfiguration;
DROP TABLE inventory.handling_unit_content;
DROP TABLE inventory.handling_unit;
