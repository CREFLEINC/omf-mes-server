import { BuiltQuery } from '../disposition/disposition-query';

/**
 * 「불합격 처리 이력」(사용자 결정 2026-12-25) — 수입검사에서 불합격한 건(부적합) 하나가 한 줄이다.
 * 공급사 입하 검사 · 공장간 도착 검사 · 공장간 반송으로 돌아온 불량을 한 목록에서 본다.
 * 식별자는 이 파일의 리터럴에서만 온다 — 요청 값은 전부 파라미터로 묶는다.
 */

export type IncomingRejectionOrigin = 'SUPPLIER' | 'TRANSFER' | 'RETURNED';

export interface IncomingRejectionFilters {
  plantId?: number;
  originCode?: IncomingRejectionOrigin;
  itemId?: number;
  supplierId?: number;
  openedFrom?: string;
  openedTo?: string;
}

/**
 * `o` — 어디서 온 것인가. 돌아온 불량은 받는 공장의 검사 의뢰를 물려받으므로 반송 전표를 먼저 본다.
 * `q` — 불합격 수량.
 */
const FROM = `
    FROM quality.nonconformance nc
    JOIN mdm.item i ON i.item_id = nc.item_id
    LEFT JOIN quality.inspection_request ir ON ir.inspection_request_id = nc.inspection_request_id
    LEFT JOIN trace.inbound_lot il ON il.inbound_lot_id = ir.inbound_lot_id AND nc.return_stock_transfer_id IS NULL
    LEFT JOIN logistics.stock_transfer ost ON ost.stock_transfer_id = COALESCE(
           nc.return_stock_transfer_id, CASE WHEN ir.target_type_code = 'TRANSFER_ARRIVAL' THEN ir.stock_transfer_id END)
    LEFT JOIN mdm.warehouse ofw ON ofw.warehouse_id = ost.from_warehouse_id
    LEFT JOIN mdm.warehouse otw ON otw.warehouse_id = ost.to_warehouse_id
    CROSS JOIN LATERAL (
      SELECT CASE WHEN nc.return_stock_transfer_id IS NOT NULL THEN 'RETURNED'
                  WHEN ost.stock_transfer_id IS NOT NULL THEN 'TRANSFER'
                  WHEN il.inbound_lot_id IS NOT NULL THEN 'SUPPLIER' END AS origin_code,
             COALESCE(otw.plant_id, il.plant_id) AS plant_id
    ) o
    LEFT JOIN mdm.plant pl ON pl.plant_id = o.plant_id
    LEFT JOIN mdm.plant fpl ON fpl.plant_id = ofw.plant_id
    LEFT JOIN mdm.partner sp ON sp.partner_id = il.supplier_id
    CROSS JOIN LATERAL (
      SELECT coalesce(sum(nl.affected_qty), 0) AS rejected_qty, coalesce(min(nl.uom_id), i.base_uom_id) AS uom_id
        FROM quality.nonconformance_lot nl WHERE nl.nonconformance_id = nc.nonconformance_id
    ) q`;

const SELECT_COLUMNS = `
      nc.nonconformance_id, nc.nonconformance_no, nc.opened_at, nc.item_id, i.item_code, i.item_name,
      o.origin_code, o.plant_id, pl.plant_name, il.supplier_id, sp.partner_name AS supplier_name, il.inbound_lot_id, il.inbound_lot_no,
      ofw.plant_id AS from_plant_id, fpl.plant_name AS from_plant_name, ost.stock_transfer_id, ost.stock_transfer_no,
      q.rejected_qty, q.uom_id`;

function conditionsOf(filters: IncomingRejectionFilters): { where: string; params: unknown[] } {
  const params: unknown[] = [];
  const parts: string[] = ['o.origin_code IS NOT NULL'];
  const add = (sql: string, value: unknown): void => {
    params.push(value);
    parts.push(sql.replace('?', `$${String(params.length)}`));
  };
  if (filters.plantId !== undefined) add('o.plant_id = ?::bigint', filters.plantId);
  if (filters.originCode !== undefined) add('o.origin_code = ?', filters.originCode);
  if (filters.itemId !== undefined) add('nc.item_id = ?::bigint', filters.itemId);
  if (filters.supplierId !== undefined) add('il.supplier_id = ?::bigint', filters.supplierId);
  // 끝 경계는 «미만»이다(반열림).
  if (filters.openedFrom !== undefined) add('nc.opened_at >= ?::timestamptz', filters.openedFrom);
  if (filters.openedTo !== undefined) add('nc.opened_at < ?::timestamptz', filters.openedTo);
  return { where: parts.join('\n   AND '), params };
}

export function incomingRejectionRowsQuery(filters: IncomingRejectionFilters, page: { skip: number; take: number }): BuiltQuery {
  const { where, params } = conditionsOf(filters);
  const limit = params.push(page.take);
  const offset = params.push(page.skip);
  return {
    sql: `SELECT ${SELECT_COLUMNS} ${FROM}
     WHERE ${where}
     ORDER BY nc.opened_at DESC, nc.nonconformance_id DESC
     LIMIT $${String(limit)} OFFSET $${String(offset)}`,
    params,
  };
}

export function incomingRejectionCountQuery(filters: IncomingRejectionFilters): BuiltQuery {
  const { where, params } = conditionsOf(filters);
  return { sql: `SELECT count(*)::int AS total ${FROM} WHERE ${where}`, params };
}
