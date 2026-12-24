\pset pager off
\echo == 조립 BOM 8826 · 사출 BOM 5943 구성품 유형
SELECT bc.bom_id, bc.sequence_no, i.item_code, i.item_name, i.item_type_code, i.mes_category_code, bc.required_qty, u.uom_code
FROM planning.bom_component bc JOIN mdm.item i ON i.item_id = bc.component_item_id LEFT JOIN mdm.uom u ON u.uom_id = bc.uom_id
WHERE bc.bom_id IN (8826, 5943) ORDER BY bc.bom_id, bc.sequence_no;
\echo == 품목 유형 분포
SELECT item_type_code, mes_category_code, count(*) FROM mdm.item GROUP BY 1, 2 ORDER BY 1, 2;
