import { reinstateRemainingSql, scrapStockSql } from '../disposition/disposition-pending';
import { BuiltQuery, REPLACED_QTY, RETURN_METHOD } from '../disposition/disposition-query';
import { CONCESSION, NORMAL, POSTED, RETURN, REWORK, SCRAP } from '../disposition/disposition-rollup';

/**
 * 「불합격 처리 이력」(사용자 결정 2026-12-25) — 수입검사에서 불합격한 건(부적합) 하나가 한 줄이다.
 * 공급사 입하 검사 · 공장간 도착 검사 · 공장간 반송으로 돌아온 불량을 한 목록에서 본다.
 * 식별자는 이 파일과 처분 조회의 상수에서만 온다 — 요청 값은 전부 파라미터로 묶는다.
 */

export type IncomingRejectionOrigin = 'SUPPLIER' | 'TRANSFER' | 'RETURNED';
export type IncomingRejectionStage = 'AWAITING_DISPOSITION' | 'AWAITING_EXECUTION' | 'AWAITING_REPLACEMENT' | 'DONE';

export interface IncomingRejectionFilters {
  plantId?: number;
  originCode?: IncomingRejectionOrigin;
  stageCode?: IncomingRejectionStage;
  itemId?: number;
  supplierId?: number;
  openedFrom?: string;
  openedTo?: string;
}

/** 다시 들어올 물건을 기다리는 반품 구분 — 교환과 공급처 재작업. */
const AWAITS_REPLACEMENT = `'EXCHANGE', 'SUPPLIER_REWORK'`;

/** 이 처분으로 나간 수량 — 전기된 폐기 · 공급사 반품 출고와, 반출한 공장간 반송. */
const SENT_QTY = `((SELECT coalesce(sum(sgl.issue_qty), 0)
          FROM logistics.goods_issue sgi
          JOIN logistics.goods_issue_line sgl ON sgl.goods_issue_id = sgi.goods_issue_id
         WHERE sgi.source_document_type_code = 'DISPOSITION_DECISION' AND sgi.source_document_id = d.disposition_decision_id
           AND sgi.status_code = '${POSTED}')
       + (SELECT coalesce(sum(stl.shipped_qty), 0)
            FROM logistics.stock_transfer srt
            JOIN logistics.stock_transfer_line stl ON stl.stock_transfer_id = srt.stock_transfer_id
           WHERE srt.return_decision_id = d.disposition_decision_id))`;

/** 이 부적합의 LOT 이 불량창고에 남았는가 — 정상 · 특채 · 재작업 뒤 재고 재등록이 할 일이 있다. */
const DEFECT_STOCK = `EXISTS (
        SELECT 1 FROM quality.nonconformance_lot xl
          JOIN inventory.inventory_balance xb ON xb.lot_id = xl.lot_id AND xb.on_hand_qty > 0
          JOIN mdm.warehouse xw ON xw.warehouse_id = xb.warehouse_id AND xw.is_defect
         WHERE xl.nonconformance_id = d.nonconformance_id)`;

/** 재작업 처분의 LOT 이 아직 재검사에 합격하지 않았는가. */
const REWORK_UNFINISHED = `EXISTS (
        SELECT 1 FROM quality.nonconformance_lot wl
          JOIN trace.lot wlot ON wlot.lot_id = wl.lot_id
         WHERE wl.nonconformance_id = d.nonconformance_id AND wlot.status_code NOT IN ('NORMAL', 'SCRAPPED'))`;

/**
 * 처분은 났는데 실행이 덜 끝났는가.
 * - 폐기: 나간 수량이 처분 수량에 못 미치고 뺄 재고가 남았다(등록만 한 출고는 아직 나간 것이 아니다).
 * - 반품: 나간 수량이 처분 수량에 못 미친다.
 * - 정상 · 특채: 불량창고에 재고가 남았고 재등록 잔량이 있다.
 * - 재작업: 재검사 합격 전이거나, 합격했는데 불량창고 재고의 재등록이 남았다.
 */
const EXECUTION_PENDING = `(
        (d.disposition_type_code = '${SCRAP}' AND d.sent_qty < d.decision_qty AND ${scrapStockSql('d')})
        OR (d.disposition_type_code = '${RETURN}' AND d.sent_qty < d.decision_qty)
        OR (d.disposition_type_code IN ('${NORMAL}', '${CONCESSION}') AND ${DEFECT_STOCK} AND ${reinstateRemainingSql('d')} > 0)
        OR (d.disposition_type_code = '${REWORK}' AND (${REWORK_UNFINISHED} OR (${DEFECT_STOCK} AND ${reinstateRemainingSql('d')} > 0))))`;

/**
 * `o` — 어디서 온 것인가. 돌아온 불량은 받는 공장의 검사 의뢰를 물려받으므로 반송 전표를 먼저 본다.
 * `q` — 불합격 수량. `dq` — 처분 요약(처분마다 나간 수량 · 다시 들어온 수량을 먼저 구한 뒤 모은다).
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
    LEFT JOIN quality.disposition_decision od ON od.disposition_decision_id = ost.return_decision_id AND nc.return_stock_transfer_id IS NOT NULL
    LEFT JOIN quality.nonconformance onc ON onc.nonconformance_id = od.nonconformance_id
    LEFT JOIN quality.nonconformance snc ON snc.nonconformance_id = nc.source_nonconformance_id
    CROSS JOIN LATERAL (
      SELECT coalesce(sum(nl.affected_qty), 0) AS rejected_qty, coalesce(min(nl.uom_id), i.base_uom_id) AS uom_id
        FROM quality.nonconformance_lot nl WHERE nl.nonconformance_id = nc.nonconformance_id
    ) q
    CROSS JOIN LATERAL (
      SELECT coalesce(sum(d.decision_qty), 0) AS decided_qty,
             coalesce(sum(d.sent_qty) FILTER (WHERE d.disposition_type_code = '${RETURN}'), 0) AS sent_out_qty,
             coalesce(sum(d.replaced_qty), 0) AS replaced_qty,
             coalesce(bool_or(${EXECUTION_PENDING}), FALSE) AS execution_pending,
             coalesce(bool_or(d.disposition_type_code = '${RETURN}' AND d.return_plan_code IN (${AWAITS_REPLACEMENT})
                              AND d.replaced_qty < d.sent_qty), FALSE) AS awaiting_replacement,
             coalesce(json_agg(json_build_object(
               'dispositionDecisionId', d.disposition_decision_id, 'dispositionTypeCode', d.disposition_type_code,
               'decisionQty', d.decision_qty, 'returnPlanCode', d.return_plan_code, 'returnMethodCode', d.return_method_code,
               'sentQty', d.sent_qty, 'replacedQty', d.replaced_qty) ORDER BY d.disposition_decision_id), '[]'::json) AS dispositions
        FROM (SELECT d.*, ${SENT_QTY} AS sent_qty, ${REPLACED_QTY} AS replaced_qty, ${RETURN_METHOD} AS return_method_code
                FROM quality.disposition_decision d WHERE d.nonconformance_id = nc.nonconformance_id) d
    ) dq
    CROSS JOIN LATERAL (
      SELECT CASE WHEN dq.decided_qty < q.rejected_qty THEN 'AWAITING_DISPOSITION'
                  WHEN dq.execution_pending THEN 'AWAITING_EXECUTION'
                  WHEN dq.awaiting_replacement THEN 'AWAITING_REPLACEMENT'
                  ELSE 'DONE' END AS stage_code
    ) st`;

/** 이 건이 공장간 반송으로 나가 보낸 공장에 선 「돌아온 불량」 건들. */
const RETURNED_AS = `(SELECT coalesce(json_agg(json_build_object('nonconformanceId', rn.nonconformance_id, 'nonconformanceNo', rn.nonconformance_no)
                                         ORDER BY rn.nonconformance_id), '[]'::json)
          FROM quality.nonconformance rn
          JOIN logistics.stock_transfer rnt ON rnt.stock_transfer_id = rn.return_stock_transfer_id
          JOIN quality.disposition_decision rnd ON rnd.disposition_decision_id = rnt.return_decision_id
         WHERE rnd.nonconformance_id = nc.nonconformance_id)`;

const SELECT_COLUMNS = `
      nc.nonconformance_id, nc.nonconformance_no, nc.opened_at, nc.item_id, i.item_code, i.item_name,
      o.origin_code, o.plant_id, pl.plant_name, il.supplier_id, sp.partner_name AS supplier_name, il.inbound_lot_id, il.inbound_lot_no,
      ofw.plant_id AS from_plant_id, fpl.plant_name AS from_plant_name, ost.stock_transfer_id, ost.stock_transfer_no,
      q.rejected_qty, q.uom_id, dq.decided_qty, dq.sent_out_qty, dq.replaced_qty, dq.dispositions, st.stage_code,
      onc.nonconformance_id AS returned_from_id, onc.nonconformance_no AS returned_from_no,
      snc.nonconformance_id AS sorted_from_id, snc.nonconformance_no AS sorted_from_no,
      ${RETURNED_AS} AS returned_as`;

function conditionsOf(filters: IncomingRejectionFilters): { where: string; params: unknown[] } {
  const params: unknown[] = [];
  const parts: string[] = ['o.origin_code IS NOT NULL'];
  const add = (sql: string, value: unknown): void => {
    params.push(value);
    parts.push(sql.replace('?', `$${String(params.length)}`));
  };
  if (filters.plantId !== undefined) add('o.plant_id = ?::bigint', filters.plantId);
  if (filters.originCode !== undefined) add('o.origin_code = ?', filters.originCode);
  if (filters.stageCode !== undefined) add('st.stage_code = ?', filters.stageCode);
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

/** 한 건 — 수입검사와 무관한 부적합이면 0행이다. */
export function incomingRejectionByIdQuery(nonconformanceId: number): BuiltQuery {
  return { sql: `SELECT ${SELECT_COLUMNS} ${FROM} WHERE o.origin_code IS NOT NULL AND nc.nonconformance_id = $1::bigint`, params: [nonconformanceId] };
}
