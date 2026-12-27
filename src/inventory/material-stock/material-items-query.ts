import { BuiltQuery, Conditions, balancePairsSql } from '../balance/balance-query';

/** 화면 「자재 재고 관리」(W-01-07)의 자재 범위와 같다. */
const MATERIAL_ITEM_TYPES = ['RAW_MATERIAL', 'SUBSIDIARY_MATERIAL', 'SEMI_FINISHED'];

export interface MaterialItemRow {
  item_id: bigint;
  item_code: string;
  item_name: string;
  erp_spec: string | null;
  item_type_code: string;
  base_uom_id: bigint;
  uom_code: string;
}

/**
 * 자재 재고 관리(W-01-07)가 보는 자재. 완제품의 자재(`itemIds`)를 주면 그 품목들이고, 아니면 그 공장 기본 BOM 의 구성 자재와
 * 잔액 행이 있는 자재다 — 재고가 있다가 0 이 된 자재도 잔액 행은 남는다.
 * 자재별 재고 목록과 잔액 조회의 재고 없는 줄이 «같은 자재» 를 보도록 한 곳에서 짓는다.
 */
export function materialItemsQuery(
  scope: { plantId: bigint; warehouseId?: number; itemIds?: bigint[] },
  narrow?: (conditions: Conditions) => void,
): BuiltQuery {
  const c = new Conditions();
  if (scope.itemIds !== undefined) {
    c.add((p) => `i.item_id = ANY(${p}::bigint[])`, scope.itemIds);
  } else {
    c.add((p) => `i.item_type_code = ANY(${p}::text[])`, MATERIAL_ITEM_TYPES);
    c.params.push(scope.plantId);
    const plant = `$${c.params.length}::bigint`;
    let warehouses = `w.plant_id = ${plant}`;
    if (scope.warehouseId !== undefined) {
      c.params.push(scope.warehouseId);
      warehouses += ` AND w.warehouse_id = $${c.params.length}::bigint`;
    }
    // `EXISTS … OR IN …` 은 품목마다 잔액 표를 처음부터 훑게 만든다 — 두 묶음을 합쳐 한 번에 거른다.
    c.raw(`i.item_id IN (SELECT s.item_id FROM (${balancePairsSql(warehouses)}) s
                         UNION ALL
                         SELECT bc.component_item_id
                           FROM planning.bom bm
                           JOIN planning.bom_component bc ON bc.bom_id = bm.bom_id
                          WHERE bm.plant_id = ${plant} AND bm.is_default)`);
  }
  narrow?.(c);
  const sql = `
    SELECT i.item_id, i.item_code, i.item_name, i.erp_spec, i.item_type_code, i.base_uom_id, u.uom_code
      FROM mdm.item i
      JOIN mdm.uom u ON u.uom_id = i.base_uom_id
     WHERE ${c.where}`;
  return { sql, params: c.params };
}
