import { CONCESSION, NORMAL, RETURN, REWORK, SCRAP } from './disposition-rollup';

/**
 * 처분 판정의 「처리 대기」(omf-all-around#375 결정 2026-12-02) — 재고 현황의 「처리 대기만」과 처분 판정 목록이 같은 식을 쓴다.
 * - 정상 · 특채: 재등록 잔량 > 0. 한도는 정상이면 판정 수량, 특채면 적용된 특채의 승인 수량이다(`stock-reinstatement-posting.ts` 의 한도와 같다).
 * - 재작업: 재검사에 합격한 LOT 의 재고가 불량창고에 남았고 재등록 잔량 > 0. 한도는 판정 수량이다(사용자 결정 2026-12-25).
 * - 폐기: 살아 있는 폐기 요청이 없고 전기된 폐기 출고가 판정 수량에 못 미친다. 결재가 반려된 등록 전표는 살아 있지 않다(다시 요청할 수 있다).
 *   뺄 재고가 없으면 처리할 것이 없다(omf-all-around#530).
 * - 반품: 재고를 보지 않는 것 말고는 폐기와 같다 — 살아 있는 공급사 반품 출고가 없고 전기된 반품 출고가 판정 수량에 못 미친다.
 *   공장간 반송의 반품 처분은 반송 이동이 그 출고 자리다 — 반송을 반출했으면 요청한 것이다.
 * ⛔ `reinstatable`·`followUpPending` 의 뜻은 바꾸지 않는다 — 이 축은 새 질의 조건으로만 쓴다.
 * 식별자는 이 파일의 리터럴에서만 온다. `d` 는 `quality.disposition_decision` 의 별칭이다.
 */

const LIVE_DISPOSAL_STATUSES = `'REGISTERED', 'POSTED', 'CANCEL_REQUESTED'`;

/**
 * 재작업 판정의 LOT 이 재검사에 합격했고(LOT 정상) 그 재고가 불량창고에 남았는가 — 불량창고에 넣은 뒤 재작업한 자재다.
 * 창고에 넣기 전에 재작업한 LOT 은 합격 뒤 PDA 적치가 일반 창고로 바로 넣는다.
 */
export const reworkDefectStockSql = (d: string): string => `EXISTS (
      SELECT 1 FROM quality.nonconformance_lot rwl
        JOIN trace.lot rl ON rl.lot_id = rwl.lot_id AND rl.status_code = 'NORMAL'
        JOIN inventory.inventory_balance rb ON rb.lot_id = rwl.lot_id AND rb.on_hand_qty > 0
        JOIN mdm.warehouse rw ON rw.warehouse_id = rb.warehouse_id AND rw.is_defect
       WHERE rwl.nonconformance_id = ${d}.nonconformance_id)`;

/** 재등록 잔량 — 정상 · 특채 · 재작업이 아니면 NULL. */
export const reinstateRemainingSql = (d: string): string => `(CASE
      WHEN ${d}.disposition_type_code IN ('${NORMAL}', '${REWORK}') THEN ${d}.decision_qty
      WHEN ${d}.disposition_type_code = '${CONCESSION}' THEN (
        SELECT coalesce(sum(c.approved_qty), 0) FROM quality.concession c
         WHERE c.nonconformance_id = ${d}.nonconformance_id
           AND c.approval_request_id IS NOT DISTINCT FROM ${d}.approval_request_id
           AND c.status_code = 'APPROVED')
    END - (
      SELECT coalesce(sum(tl.received_qty), 0) FROM logistics.stock_transfer t
        JOIN logistics.stock_transfer_line tl ON tl.stock_transfer_id = t.stock_transfer_id
       WHERE t.disposition_decision_id = ${d}.disposition_decision_id))`;

/** 이 판정에 살아 있는 폐기 요청(폐기 출고 전표)이 있는가. */
export const disposalRequestedSql = (d: string): string => `(EXISTS (
      SELECT 1 FROM logistics.goods_issue rgi
        LEFT JOIN app.approval_request rar ON rar.approval_request_id = rgi.approval_request_id
       WHERE rgi.source_document_type_code = 'DISPOSITION_DECISION'
         AND rgi.source_document_id = ${d}.disposition_decision_id
         AND rgi.status_code IN (${LIVE_DISPOSAL_STATUSES})
         AND NOT (rgi.status_code = 'REGISTERED' AND rar.status_code IS NOT DISTINCT FROM 'REJECTED'))
      OR EXISTS (SELECT 1 FROM logistics.stock_transfer rrt WHERE rrt.return_decision_id = ${d}.disposition_decision_id))`;

/**
 * 이 부적합의 LOT 이 창고(이동 중 포함)에 남았는가 — 폐기로 더 뺄 것이 있다. 창고에 넣기 전에 폐기한 LOT 은 재고가 없어
 * 처분만으로 끝난다(omf-all-around#530 · `inbound-lot-finalizable.ts` 와 같은 뜻).
 */
export const scrapStockSql = (d: string): string => `EXISTS (
        SELECT 1 FROM quality.nonconformance_lot sl
          JOIN inventory.inventory_balance sb ON sb.lot_id = sl.lot_id AND sb.on_hand_qty > 0
         WHERE sl.nonconformance_id = ${d}.nonconformance_id)`;

/** 전기된 폐기 출고 합. */
const postedDisposalSql = (d: string): string => `(
      SELECT coalesce(sum(pgl.issue_qty), 0) FROM logistics.goods_issue pgi
        JOIN logistics.goods_issue_line pgl ON pgl.goods_issue_id = pgi.goods_issue_id
       WHERE pgi.source_document_type_code = 'DISPOSITION_DECISION'
         AND pgi.source_document_id = ${d}.disposition_decision_id
         AND pgi.status_code = 'POSTED')`;

/** 처리가 남은 판정인가. */
export const actionPendingSql = (d: string): string => `(
      (${d}.disposition_type_code IN ('${NORMAL}', '${CONCESSION}') AND ${reinstateRemainingSql(d)} > 0)
      OR (${d}.disposition_type_code = '${REWORK}' AND ${reworkDefectStockSql(d)} AND ${reinstateRemainingSql(d)} > 0)
      OR (${d}.disposition_type_code IN ('${SCRAP}', '${RETURN}') AND NOT ${disposalRequestedSql(d)} AND ${postedDisposalSql(d)} < ${d}.decision_qty
          AND (${d}.disposition_type_code <> '${SCRAP}' OR ${scrapStockSql(d)})))`;

/** 이 LOT 에 처리가 남은 판정이 있는가 — 재고 현황의 「처리 대기만」. `lotIdSql` 은 LOT id 를 내는 SQL 식이다. */
export const lotActionPendingSql = (lotIdSql: string): string => `EXISTS (
      SELECT 1 FROM quality.nonconformance_lot pnl
        JOIN quality.disposition_decision pd ON pd.nonconformance_id = pnl.nonconformance_id
       WHERE pnl.lot_id = ${lotIdSql} AND ${actionPendingSql('pd')})`;
