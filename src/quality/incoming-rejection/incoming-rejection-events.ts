import { BuiltQuery } from '../disposition/disposition-query';
import { POSTED, RETURN } from '../disposition/disposition-rollup';

/**
 * 불합격 건 하나의 시간순 이력(사용자 결정 2026-12-25) — 불합격 → 처분 → 내보냄(반품 출고 · 반송 · 폐기) → 반송 도착 → 재고 재등록 → 교환품 도착.
 * 표마다 흩어진 사실을 한 줄로 모을 뿐 새로 기록하지 않는다. 취소됐거나 등록만 한 출고는 싣지 않는다.
 */
export type IncomingRejectionEventCode =
  | 'REJECTED' | 'RETURNED' | 'DISPOSITION_DECIDED' | 'SUPPLIER_RETURN_ISSUED' | 'SCRAP_ISSUED'
  | 'RETURN_SHIPPED' | 'RETURN_ARRIVED' | 'REINSTATED' | 'REPLACEMENT_RECEIVED';

export interface IncomingRejectionEventRow {
  occurred_at: Date; event_code: IncomingRejectionEventCode; document_type_code: string; document_id: bigint; document_no: string | null;
  detail_code: string | null; qty: unknown; by_name: string | null;
}

/** 계약 `IncomingRejectionEvent`. */
export interface IncomingRejectionEventView {
  occurredAt: string;
  eventCode: IncomingRejectionEventCode;
  documentTypeCode: string;
  documentId: number;
  documentNo: string | null;
  detailCode: string | null;
  qty: number;
  byName: string | null;
}

/**
 * `recorded_at` — 서버가 그 일을 적은 시각. 줄은 이 순서로 세운다: 출고 · 이동의 일시는 단말이 보낸 값이라 서로 앞뒤가 바뀔 수 있다.
 * `seq` 는 같은 시각의 줄을 일이 벌어지는 순서로 세운다.
 * 교환품 도착의 일시 · 한 사람은 그 입하 마감 · 이동 도착의 것이다 — 교환품 표시는 고칠 때마다 행이 새로 서서 그 행의 시각을 쓰면 「고친 때」가 된다.
 * 줄 순서만 그 행의 시각으로 세운다(입하 마감 · 도착 일시는 본문 값이라 반품 출고보다 앞설 수 있다).
 */
const EVENTS = `
    SELECT nc.opened_at AS occurred_at, nc.created_at AS recorded_at, 1 AS seq,
           CASE WHEN nc.return_stock_transfer_id IS NULL THEN 'REJECTED' ELSE 'RETURNED' END AS event_code,
           CASE WHEN nc.return_stock_transfer_id IS NULL THEN 'INSPECTION_REQUEST' ELSE 'STOCK_TRANSFER' END AS document_type_code,
           COALESCE(nc.return_stock_transfer_id, nc.inspection_request_id) AS document_id,
           CASE WHEN nc.return_stock_transfer_id IS NULL THEN ir.inspection_request_no ELSE rst.stock_transfer_no END AS document_no,
           NULL::text AS detail_code,
           (SELECT coalesce(sum(nl.affected_qty), 0) FROM quality.nonconformance_lot nl WHERE nl.nonconformance_id = nc.nonconformance_id) AS qty,
           nc.created_by AS by_id
      FROM quality.nonconformance nc
      LEFT JOIN quality.inspection_request ir ON ir.inspection_request_id = nc.inspection_request_id
      LEFT JOIN logistics.stock_transfer rst ON rst.stock_transfer_id = nc.return_stock_transfer_id
     WHERE nc.nonconformance_id = $1::bigint
    UNION ALL
    SELECT d.decided_at, d.created_at, 2, 'DISPOSITION_DECIDED', 'DISPOSITION_DECISION', d.disposition_decision_id, NULL,
           d.disposition_type_code || COALESCE(':' || d.return_plan_code, ''), d.decision_qty, d.decided_by
      FROM quality.disposition_decision d WHERE d.nonconformance_id = $1::bigint
    UNION ALL
    SELECT gi.issued_at, gi.created_at, 3, CASE WHEN d.disposition_type_code = '${RETURN}' THEN 'SUPPLIER_RETURN_ISSUED' ELSE 'SCRAP_ISSUED' END, 'GOODS_ISSUE',
           gi.goods_issue_id, gi.goods_issue_no, NULL,
           (SELECT coalesce(sum(gil.issue_qty), 0) FROM logistics.goods_issue_line gil WHERE gil.goods_issue_id = gi.goods_issue_id), gi.created_by
      FROM quality.disposition_decision d
      JOIN logistics.goods_issue gi ON gi.source_document_type_code = 'DISPOSITION_DECISION' AND gi.source_document_id = d.disposition_decision_id
                                   AND gi.status_code = '${POSTED}'
     WHERE d.nonconformance_id = $1::bigint
    UNION ALL
    SELECT rt.shipped_at, rt.created_at, 3, 'RETURN_SHIPPED', 'STOCK_TRANSFER', rt.stock_transfer_id, rt.stock_transfer_no, NULL,
           (SELECT coalesce(sum(l.shipped_qty), 0) FROM logistics.stock_transfer_line l WHERE l.stock_transfer_id = rt.stock_transfer_id), rt.created_by
      FROM quality.disposition_decision d
      JOIN logistics.stock_transfer rt ON rt.return_decision_id = d.disposition_decision_id AND rt.shipped_at IS NOT NULL
     WHERE d.nonconformance_id = $1::bigint
    UNION ALL
    SELECT rt.received_at, rt.updated_at, 4, 'RETURN_ARRIVED', 'STOCK_TRANSFER', rt.stock_transfer_id, rt.stock_transfer_no, NULL,
           (SELECT coalesce(sum(l.received_qty), 0) FROM logistics.stock_transfer_line l WHERE l.stock_transfer_id = rt.stock_transfer_id), rt.updated_by
      FROM quality.disposition_decision d
      JOIN logistics.stock_transfer rt ON rt.return_decision_id = d.disposition_decision_id AND rt.received_at IS NOT NULL
     WHERE d.nonconformance_id = $1::bigint
    UNION ALL
    SELECT COALESCE(t.received_at, t.shipped_at), t.created_at, 4, 'REINSTATED', 'STOCK_TRANSFER', t.stock_transfer_id, t.stock_transfer_no, NULL,
           (SELECT coalesce(sum(l.received_qty), 0) FROM logistics.stock_transfer_line l WHERE l.stock_transfer_id = t.stock_transfer_id), t.created_by
      FROM quality.disposition_decision d
      JOIN logistics.stock_transfer t ON t.disposition_decision_id = d.disposition_decision_id
     WHERE d.nonconformance_id = $1::bigint
    UNION ALL
    SELECT COALESCE(il.received_closed_at, rep.created_at), rep.created_at, 5, 'REPLACEMENT_RECEIVED', 'INBOUND_LOT',
           il.inbound_lot_id, il.inbound_lot_no, NULL, rep.replaced_qty, COALESCE(il.received_closed_by, rep.created_by)
      FROM quality.disposition_decision d
      JOIN logistics.goods_issue gi ON gi.source_document_type_code = 'DISPOSITION_DECISION' AND gi.source_document_id = d.disposition_decision_id
      JOIN logistics.inbound_lot_replacement rep ON rep.goods_issue_id = gi.goods_issue_id
      JOIN trace.inbound_lot il ON il.inbound_lot_id = rep.inbound_lot_id
     WHERE d.nonconformance_id = $1::bigint
    UNION ALL
    SELECT COALESCE(at.received_at, trep.created_at), trep.created_at, 5, 'REPLACEMENT_RECEIVED', 'STOCK_TRANSFER',
           at.stock_transfer_id, at.stock_transfer_no, NULL, trep.replaced_qty, CASE WHEN at.received_at IS NULL THEN trep.created_by ELSE at.updated_by END
      FROM quality.disposition_decision d
      JOIN logistics.stock_transfer rt ON rt.return_decision_id = d.disposition_decision_id
      JOIN logistics.stock_transfer_replacement trep ON trep.return_stock_transfer_id = rt.stock_transfer_id
      JOIN logistics.stock_transfer at ON at.stock_transfer_id = trep.stock_transfer_id
     WHERE d.nonconformance_id = $1::bigint`;

export function incomingRejectionEventsQuery(nonconformanceId: number): BuiltQuery {
  return {
    sql: `SELECT e.occurred_at, e.event_code, e.document_type_code, e.document_id, e.document_no, e.detail_code, e.qty, u.user_name AS by_name
      FROM (${EVENTS}) e
      LEFT JOIN app.app_user u ON u.app_user_id = e.by_id
     ORDER BY e.recorded_at, e.seq, e.document_id`,
    params: [nonconformanceId],
  };
}

export const incomingRejectionEventView = (row: IncomingRejectionEventRow): IncomingRejectionEventView => ({
  occurredAt: row.occurred_at.toISOString(), eventCode: row.event_code, documentTypeCode: row.document_type_code,
  documentId: Number(row.document_id), documentNo: row.document_no, detailCode: row.detail_code, qty: Number(row.qty), byName: row.by_name,
});
