import { actionPendingSql, disposalRequestedSql, reinstateRemainingSql, reworkDefectStockSql } from './disposition-pending';
import { ISSUE_FOLLOW_UP_TYPES, NORMAL, POSTED } from './disposition-rollup';

/**
 * `GET /quality/disposition-decisions` 의 SQL — 원시 SQL 이다(0단계 선례 `lot-status-query.ts`).
 * ⛔ **왜.** `lotId`·`lotNo` 는 `nonconformance_lot` 이 «하나»일 때만 싣는다(§1-4-1 접기 — Prisma
 * 관계로는 못 그린다). `followUpPending`·`reinstatable` 은 페이지네이션 «전»에 걸러야 하는데
 * `dispositionFollowUp()` 은 행 «하나」를 받는 순수 함수라 그 자리에서 못 부른다 — §2 가 지시한
 * 대로 같은 판정을 SQL 로 다시 적는다. ⭐⭐ `SCRAP`·`NORMAL`·`POSTED` 는 그 파일이 export 해 둔
 * 상수를 «그대로」 쓴다 — 새 문자열을 쓰면 두 판정이 말없이 갈릴 수 있다(`disposition-view.ts`
 * 의 `assertFollowUpInvariant` 가 그 갈림을 런타임에 잡는다). 식별자는 이 파일의 상수·리터럴
 * 에서만 온다 — 요청 값은 전부 파라미터로 묶는다.
 */

export interface DispositionFilters {
  dispositionTypeCode?: string;
  nonconformanceId?: number;
  lotId?: number;
  /** 여러 LOT 을 한 번에(사용자 결정 2026-12-26) — 걸린 LOT 은 `matchedLotIds` 로 낸다. */
  lotIds?: number[];
  itemId?: number;
  decidedFrom?: string;
  decidedTo?: string;
  warehouseId?: number;
  reinstatable?: boolean;
  followUpPending?: boolean;
  /** 품목 유형(여럿) — 재고 현황의 자재 · 제품 범위(omf-all-around#375). */
  itemTypeCode?: string[];
  /** 처리가 남은 판정만(`disposition-pending.ts`). */
  actionPending?: boolean;
}

export interface BuiltQuery {
  sql: string;
  params: unknown[];
}

/**
 * `fu` — 이 결정을 원천으로 하는 «전기된» 폐기·공급사 반품 출고 합(§0 #3 · R-3 ⓑ `POSTED` 만 센다). count 도 이 축으로 거른다.
 * 공장간 반송의 반품 처분은 출고가 아니라 반송 이동이 후속이다 — 보낸 공장에 «도착한» 수량을 더한다(사용자 결정 2026-12-25).
 */
const FROM_CORE = `
    FROM quality.disposition_decision d
    JOIN quality.nonconformance nc ON nc.nonconformance_id = d.nonconformance_id
    JOIN mdm.item i ON i.item_id = nc.item_id
    JOIN app.app_user u ON u.app_user_id = d.decided_by
    LEFT JOIN LATERAL (
      SELECT coalesce(sum(gil.issue_qty), 0) + (
               SELECT coalesce(sum(rtl.received_qty), 0)
                 FROM logistics.stock_transfer rt
                 JOIN logistics.stock_transfer_line rtl ON rtl.stock_transfer_id = rt.stock_transfer_id
                WHERE rt.return_decision_id = d.disposition_decision_id) AS posted_qty
        FROM logistics.goods_issue gi
        JOIN logistics.goods_issue_line gil ON gil.goods_issue_id = gi.goods_issue_id
       WHERE gi.source_document_type_code = 'DISPOSITION_DECISION'
         AND gi.source_document_id = d.disposition_decision_id
         AND gi.status_code = '${POSTED}'
    ) fu ON TRUE`;

/**
 * 특채 판정의 LOT(적용된 특채의 LOT)에 불량창고 재고가 남았는가 — 재고 재등록이 할 일이 있는가(omf-all-around#207).
 * 입고 전에 특채된 LOT 은 입고가 바로 정상 창고로 넣으므로 재등록 대상이 아니다. WHERE 와 응답이 같은 식을 쓴다.
 * 특채는 결재 없이 바로 적용돼(omf-all-around#352) 판정과 특채를 결재가 아니라 부적합으로 잇는다 — 특채는 남은 수량 전부라 부적합마다 한 번이다.
 */
const CONCESSION_DEFECT_STOCK = `EXISTS (
      SELECT 1 FROM quality.concession c
        JOIN inventory.inventory_balance b ON b.lot_id = c.lot_id AND b.on_hand_qty > 0
        JOIN mdm.warehouse w ON w.warehouse_id = b.warehouse_id AND w.is_defect
       WHERE c.nonconformance_id = d.nonconformance_id AND c.status_code = 'APPROVED')`;

/** 재등록할 불량창고 재고가 있는 특채 · 재작업 판정인가 — WHERE 와 응답이 같은 식을 쓴다. */
const DEFECT_STOCK_TO_REINSTATE = `(
      (d.disposition_type_code = 'CONCESSION' AND ${CONCESSION_DEFECT_STOCK})
      OR (d.disposition_type_code = 'REWORK' AND ${reworkDefectStockSql('d')}))`;

/**
 * 반품 처분을 무엇으로 내보내는가 — 다른 공장에서 받아 도착 검사에서 불합격한 자재는 공장간 반송, 그 밖은 공급사 반품 출고.
 * 보낸 공장에 돌아온 불량(`return_stock_transfer_id`)은 검사 의뢰를 물려받았을 뿐 공급사로 반품한다. 반품이 아니면 NULL.
 * `d`(처분) · `nc`(그 부적합) 별칭을 쓴다 — 불합격 처리 이력(`incoming-rejection-query.ts`)이 같은 식을 쓴다.
 */
export const RETURN_METHOD = `(CASE WHEN d.disposition_type_code = 'RETURN' THEN
      CASE WHEN nc.return_stock_transfer_id IS NULL AND EXISTS (
             SELECT 1 FROM quality.inspection_request mir
              WHERE mir.inspection_request_id = nc.inspection_request_id AND mir.target_type_code = 'TRANSFER_ARRIVAL')
           THEN 'INTERPLANT_RETURN' ELSE 'SUPPLIER_RETURN' END
    END)`;

// `derived` — 선별 판정이면 옮긴 LOT 의 새 부적합(선별은 부적합마다 한 번 · omf-all-around#352 종결 안내의 이동 단추).
// `lotinfo` — 하나일 때만 값(§1-4-1). 응답 전용(WHERE 가 안 본다) — count 는 `FROM_CORE` 만 쓴다(Nit-3).
const FROM = `${FROM_CORE}
    LEFT JOIN LATERAL (
      SELECT CASE WHEN count(*) = 1 THEN min(nl.lot_id) END AS lot_id,
             CASE WHEN count(*) = 1 THEN min(l.lot_no) END AS lot_no
        FROM quality.nonconformance_lot nl
        JOIN trace.lot l ON l.lot_id = nl.lot_id
       WHERE nl.nonconformance_id = d.nonconformance_id
    ) lotinfo ON TRUE
    LEFT JOIN LATERAL (
      SELECT sn.nonconformance_id AS new_nonconformance_id, sn.nonconformance_no AS new_nonconformance_no
        FROM quality.nonconformance sn
       WHERE d.disposition_type_code = 'SORT' AND sn.source_nonconformance_id = d.nonconformance_id
       ORDER BY sn.nonconformance_id
       LIMIT 1
    ) derived ON TRUE`;

/** 이 반품 처분으로 나간 것의 교환품으로 다시 들어온 수량 — 공급사 반품이면 입하 LOT 의, 공장간 반송이면 다시 온 이동의 교환품 표시 합. */
export const REPLACED_QTY = `((SELECT coalesce(sum(rep.replaced_qty), 0)
          FROM logistics.inbound_lot_replacement rep
          JOIN logistics.goods_issue rgi ON rgi.goods_issue_id = rep.goods_issue_id
         WHERE rgi.source_document_type_code = 'DISPOSITION_DECISION' AND rgi.source_document_id = d.disposition_decision_id)
       + (SELECT coalesce(sum(trep.replaced_qty), 0)
            FROM logistics.stock_transfer_replacement trep
            JOIN logistics.stock_transfer rtr ON rtr.stock_transfer_id = trep.return_stock_transfer_id
           WHERE rtr.return_decision_id = d.disposition_decision_id))`;

const SELECT_COLUMNS = `
      d.disposition_decision_id, d.nonconformance_id, d.disposition_type_code, d.decision_qty,
      d.uom_id, d.reason, d.decided_by, d.decided_at, d.approval_request_id, d.sort_good_qty, d.sort_defect_qty, d.return_plan_code,
      nc.nonconformance_no, nc.item_id, i.item_code, i.item_name, u.user_name AS decided_by_name,
      lotinfo.lot_id, lotinfo.lot_no, fu.posted_qty, derived.new_nonconformance_id, derived.new_nonconformance_no,
      ${DEFECT_STOCK_TO_REINSTATE} AS defect_stock_to_reinstate,
      ${RETURN_METHOD} AS return_method_code,
      ${REPLACED_QTY} AS replaced_qty,
      ${reinstateRemainingSql('d')} AS reinstate_remaining_qty,
      ${disposalRequestedSql('d')} AS disposal_requested`;

/**
 * ⭐⭐ `reinstatable`(= 정상이거나, 특채 · 재검 합격한 재작업이고 그 LOT 에 불량창고 재고가 남은 것)과 `followUpPending`(= 폐기·반품이고
 * «전기된 출고 합 < decisionQty»)은 `dispositionFollowUp()` 의 판정과 «한 글자도」 달라선
 * 안 된다(§2). `numeric(20,6)` 비교는 PostgreSQL 이 정확히 하므로(부동소수 함정은 TS 의
 * `Number()` 산술에만 있다 · ①a Major-2) 여기서는 그대로 비교해도 된다.
 */
function conditionsOf(filters: DispositionFilters): { where: string; params: unknown[] } {
  const params: unknown[] = [];
  const parts: string[] = [];
  const add = (sql: string, value: unknown): void => {
    params.push(value);
    parts.push(sql.replace('?', `$${params.length}`));
  };

  if (filters.dispositionTypeCode !== undefined) add('d.disposition_type_code = ?', filters.dispositionTypeCode);
  if (filters.nonconformanceId !== undefined) add('d.nonconformance_id = ?::bigint', filters.nonconformanceId);
  if (filters.itemId !== undefined) add('nc.item_id = ?::bigint', filters.itemId);
  // ⭐ nullable 관계를 «등치」가 아니라 EXISTS 로 건다(I-20 R-23 계열).
  if (filters.lotId !== undefined) {
    add('EXISTS (SELECT 1 FROM quality.nonconformance_lot fl WHERE fl.nonconformance_id = d.nonconformance_id AND fl.lot_id = ?::bigint)', filters.lotId);
  }
  if (filters.lotIds !== undefined) {
    add('EXISTS (SELECT 1 FROM quality.nonconformance_lot fl WHERE fl.nonconformance_id = d.nonconformance_id AND fl.lot_id = ANY(?::bigint[]))', filters.lotIds);
  }
  if (filters.warehouseId !== undefined) {
    add(
      'EXISTS (SELECT 1 FROM quality.nonconformance_lot wl JOIN inventory.inventory_balance wb ON wb.lot_id = wl.lot_id WHERE wl.nonconformance_id = d.nonconformance_id AND wb.warehouse_id = ?::bigint)',
      filters.warehouseId,
    );
  }
  // ⛔ 「미만」 반열림(공유계약 L-3-1) — decidedTo 와 같은 시각의 행은 뺀다.
  if (filters.decidedFrom !== undefined) add('d.decided_at >= ?::timestamptz', filters.decidedFrom);
  if (filters.decidedTo !== undefined) add('d.decided_at < ?::timestamptz', filters.decidedTo);
  if (filters.reinstatable !== undefined) {
    params.push(NORMAL);
    const reinstatable = `(d.disposition_type_code = $${params.length} OR ${DEFECT_STOCK_TO_REINSTATE})`;
    parts.push(filters.reinstatable ? reinstatable : `NOT ${reinstatable}`);
  }
  if (filters.followUpPending !== undefined) {
    add(
      filters.followUpPending
        ? 'd.disposition_type_code = ANY(?::text[]) AND fu.posted_qty < d.decision_qty'
        : '(d.disposition_type_code <> ALL(?::text[]) OR fu.posted_qty >= d.decision_qty)',
      ISSUE_FOLLOW_UP_TYPES,
    );
  }

  if (filters.itemTypeCode !== undefined) add('i.item_type_code = ANY(?::text[])', filters.itemTypeCode);
  if (filters.actionPending !== undefined) parts.push(filters.actionPending ? actionPendingSql('d') : `NOT ${actionPendingSql('d')}`);

  return { where: parts.length === 0 ? 'TRUE' : parts.join('\n   AND '), params };
}

/** 기본 정렬 — 계약이 `sort` 질의를 안 줬다(§4-2). 2차 키로 동률을 깬다(I-20 R-10 계열). */
export function dispositionRowsQuery(filters: DispositionFilters, page: { skip: number; take: number }): BuiltQuery {
  const { where, params } = conditionsOf(filters);
  const limit = params.push(page.take);
  const offset = params.push(page.skip);
  const sql = `
    SELECT ${SELECT_COLUMNS}
      ${FROM}
     WHERE ${where}
     ORDER BY d.decided_at DESC, d.disposition_decision_id DESC
     LIMIT $${limit} OFFSET $${offset}`;
  return { sql, params };
}

/** `page.total` 은 필터 «전체» 기준이다 — 페이지 안에서 세지 않는다. */
export function dispositionCountQuery(filters: DispositionFilters): BuiltQuery {
  const { where, params } = conditionsOf(filters);
  return { sql: `SELECT count(*)::int AS total ${FROM_CORE} WHERE ${where}`, params };
}

export function dispositionByIdQuery(dispositionDecisionId: number): BuiltQuery {
  return { sql: `SELECT ${SELECT_COLUMNS} ${FROM} WHERE d.disposition_decision_id = $1::bigint`, params: [dispositionDecisionId] };
}

/**
 * I-21 PR ②b(`disposition-by-nonconformance.ts`)가 쓰는 전건 나열 — 질의 칸이 0 이라
 * LIMIT/OFFSET 이 없다(§1-2 · 51번째가 조용히 사라지면 안 된다). ⭐ 리뷰 Minor-4 — `SELECT_COLUMNS`·
 * `FROM` 을 export 해 다른 파일에서 SQL 을 조립하는 대신, 조립을 이 파일 안에 가둔다 — 머리
 * 주석(`:10-11`)의 「식별자는 이 파일의 상수·리터럴에서만 온다」를 그대로 지킨다.
 */
export function dispositionByNonconformanceQuery(nonconformanceId: number): BuiltQuery {
  return {
    sql: `SELECT ${SELECT_COLUMNS} ${FROM} WHERE d.nonconformance_id = $1::bigint ORDER BY d.decided_at DESC, d.disposition_decision_id DESC`,
    params: [nonconformanceId],
  };
}
