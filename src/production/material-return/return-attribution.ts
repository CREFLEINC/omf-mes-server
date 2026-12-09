import { Prisma } from '@prisma/client';

import { ISSUE_REQUEST_PATH } from '../../core/material-issue/work-order-issues';
import { ATTRIBUTION, AttributionCode } from './material-return.constants';

/**
 * 반납 귀속(피처 019 research R-2) — 반납 LOT 마다 「가장 최근 W/O 출고 라인」과 그 LOT 을 지금 가진 W/O, 반납 가능 양.
 *
 * - 출고 → W/O 경로: core 공용 조각 `ISSUE_REQUEST_PATH`(`core/material-issue/work-order-issues.ts` · 017·020 과 같다). 피킹 지시는 출고 요청 하나 = W/O 하나이고 부분 출고는 분할 LOT 이
 *   되므로(008) 현장에 나간 LOT 하나는 W/O 하나의 것이다.
 * - 가장 최근 = 전기된(취소 안 된) W/O 경로 라인 중 출고 시각, 같으면 라인 id 가 가장 늦은 것.
 * - 반납 가능 양 = 그 라인 수량 − `goods_issue_line_id` 가 그 라인인 반납 줄 합(귀속 없음 줄 포함 — 그 출고 뒤의 반납이다).
 * - W/O 자재 넘김(사용자 결정 2026-12-10): 그 출고 뒤에 LOT 을 넘겼으면 «받은 W/O» 가 지금 가진다 — 귀속은 받은 W/O,
 *   반납 가능 양은 받은 양 − 그 넘김 뒤의 반납 줄 합이다. 재고가 나온 자리(출고 창고·도착 위치)는 출고 라인 그대로다.
 */

const POSTED = 'POSTED';
const WORK_ORDER_REQUEST = 'WORK_ORDER';
const ZERO = new Prisma.Decimal(0);

/** 그 LOT 이 실린 출고 라인 하나 — W/O 경로가 아니면 요청 유형·W/O 가 비어 있다. */
export interface IssueCandidate {
  goodsIssueLineId: bigint;
  lotId: bigint;
  issuedAt: Date;
  issueQty: Prisma.Decimal;
  uomId: bigint;
  issueStatusCode: string;
  cancelled: boolean;
  requestTypeCode: string | null;
  workOrderId: bigint | null;
  workOrderNo: string | null;
  /** 출고 생산창고 — 위치 없이 반납하면 이 창고 적치 대기로 들어간다. */
  sourceWarehouseId: bigint;
  /** 출고의 도착 위치(#362 전 출고분만 있다) — 그 LOT 잔액이 남아 있으면 반납이 거기서 뺀다(R-3). */
  destinationLocationId: bigint | null;
  /** 그 출고 뒤의 살아 있는 넘김 중 가장 늦은 것 — 없으면 출고 W/O 가 그대로 가진다. */
  transfer: { workOrderId: bigint; workOrderNo: string; qty: Prisma.Decimal; at: Date } | null;
  /** 그 출고 라인에 걸린 반납 줄 합 — 넘김이 있으면 그 넘김 뒤의 것만(받은 W/O 가 가진 뒤의 반납). */
  returned: Prisma.Decimal;
}

/** 그 LOT 을 지금 가진 W/O 와 가진 양 — 귀속 대상이자 반납 가능 양의 기준. `since` 는 가지게 된 시각. */
export interface Holding { workOrderId: bigint; workOrderNo: string; qty: Prisma.Decimal; since: Date }

export type WorkOrderIssue = IssueCandidate & { workOrderId: bigint; workOrderNo: string };

function isWorkOrderIssue(row: IssueCandidate): row is WorkOrderIssue {
  return row.issueStatusCode === POSTED && !row.cancelled && row.requestTypeCode === WORK_ORDER_REQUEST
    && row.workOrderId !== null && row.workOrderNo !== null;
}

function later(a: IssueCandidate, b: IssueCandidate): boolean {
  const at = a.issuedAt.getTime() - b.issuedAt.getTime();
  return at !== 0 ? at > 0 : a.goodsIssueLineId > b.goodsIssueLineId;
}

/** LOT 마다 가장 최근 W/O 출고 라인. W/O 출고 이력이 없는 LOT 은 빠진다(FR-003). */
export function latestWorkOrderIssues(rows: readonly IssueCandidate[]): Map<bigint, WorkOrderIssue> {
  const latest = new Map<bigint, WorkOrderIssue>();
  for (const row of rows) {
    if (!isWorkOrderIssue(row)) continue;
    const seen = latest.get(row.lotId);
    if (seen === undefined || later(row, seen)) latest.set(row.lotId, row);
  }
  return latest;
}

/** 지금 가진 W/O — 출고 뒤에 넘겼으면 받은 W/O 가 받은 양만큼, 아니면 출고 W/O 가 출고량만큼 가진다. */
export function holdingOf(issue: WorkOrderIssue): Holding {
  if (issue.transfer === null) return { workOrderId: issue.workOrderId, workOrderNo: issue.workOrderNo, qty: issue.issueQty, since: issue.issuedAt };
  return { workOrderId: issue.transfer.workOrderId, workOrderNo: issue.transfer.workOrderNo, qty: issue.transfer.qty, since: issue.transfer.at };
}

/**
 * 그 출고 뒤의 살아 있는 넘김 중 가장 늦은 것(LATERAL 안에 쓴다) — LOT 조회와 「W/O 로 찾기」 목록이 같이 쓴다.
 * 출고 전표 «등록» 시각과 견준다 — 출고 시각(`issued_at`)은 현장이 보낸 값이라 서버 시각인 넘김 등록 시각과 견줄 수 없다.
 * 다시 출고된 LOT 은 그 전 출고 때의 넘김을 보지 않는다. 받은 W/O 가 또 넘기면 마지막에 받은 W/O 가 가진다.
 */
export function holdingTransferSql(lotId: Prisma.Sql, issueCreatedAt: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`
      SELECT t.to_work_order_id, t.qty, t.created_at
        FROM production.work_order_close_adjustment t
       WHERE t.lot_id = ${lotId} AND t.kind_code = 'TRANSFER' AND t.cancelled_at IS NULL AND t.created_at > ${issueCreatedAt}
       ORDER BY t.work_order_close_adjustment_id DESC LIMIT 1`;
}

/** 그 출고 라인의 반납 줄 합 — `since` 가 있으면(넘김) 그 뒤의 것만. */
export function returnedSql(goodsIssueLineId: Prisma.Sql, since: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`COALESCE((
      SELECT SUM(r.return_qty) FROM production.material_return_line r
       WHERE r.goods_issue_line_id = ${goodsIssueLineId} AND (${since} IS NULL OR r.created_at > ${since})), 0)`;
}

/** 반납 가능 양(FR-003) — 0 아래로 내려가지 않는다. */
export function returnableQty(heldQty: Prisma.Decimal, returned: Prisma.Decimal): Prisma.Decimal {
  const left = heldQty.minus(returned);
  return left.isNegative() ? ZERO : left;
}

/** 귀속(FR-010·011·016) — 최종 마감 W/O 는 고른 줄도 귀속 없음이다. */
export function attributionOf(
  workOrderId: bigint, finalized: boolean, picked: boolean,
): { workOrderId: bigint | null; attributionCode: AttributionCode } {
  if (finalized) return { workOrderId: null, attributionCode: ATTRIBUTION.NONE_FINALIZED };
  return { workOrderId, attributionCode: picked ? ATTRIBUTION.WORK_ORDER_PICKED : ATTRIBUTION.AUTO_LATEST_ISSUE };
}

type Db = Pick<Prisma.TransactionClient, '$queryRaw'>;

interface CandidateRow {
  goods_issue_line_id: bigint; lot_id: bigint; issued_at: Date; issue_qty: Prisma.Decimal; uom_id: bigint;
  status_code: string; cancelled: boolean; request_type_code: string | null; work_order_id: bigint | null;
  work_order_no: string | null; source_warehouse_id: bigint; destination_location_id: bigint | null;
  transfer_work_order_id: bigint | null; transfer_work_order_no: string | null; transfer_qty: Prisma.Decimal | null; transfer_at: Date | null;
  returned: Prisma.Decimal;
}

/** 그 LOT 들이 실린 출고 라인 전부(경로를 따라 요청 유형·W/O 를 붙인다) — 고르기는 `latestWorkOrderIssues`. */
export async function issueCandidates(db: Db, lotIds: readonly bigint[]): Promise<IssueCandidate[]> {
  if (lotIds.length === 0) return [];
  const rows = await db.$queryRaw<CandidateRow[]>`
    SELECT gil.goods_issue_line_id, gil.lot_id, gi.issued_at, gil.issue_qty, gil.uom_id, gi.status_code,
           (gi.cancelled_at IS NOT NULL) AS cancelled, mir.request_type_code, mir.work_order_id, wo.work_order_no,
           gi.source_warehouse_id,
           CASE WHEN gi.destination_type_code = 'LOCATION' THEN gi.destination_id END AS destination_location_id,
           ht.to_work_order_id AS transfer_work_order_id, hw.work_order_no AS transfer_work_order_no, ht.qty AS transfer_qty, ht.created_at AS transfer_at,
           ${returnedSql(Prisma.sql`gil.goods_issue_line_id`, Prisma.sql`ht.created_at`)} AS returned
      FROM logistics.goods_issue_line gil ${ISSUE_REQUEST_PATH}
      LEFT JOIN production.work_order wo ON wo.work_order_id = mir.work_order_id
      LEFT JOIN LATERAL (${holdingTransferSql(Prisma.sql`gil.lot_id`, Prisma.sql`gi.created_at`)}) ht ON true
      LEFT JOIN production.work_order hw ON hw.work_order_id = ht.to_work_order_id
     WHERE gil.lot_id = ANY(${[...new Set(lotIds)]}::bigint[])`;
  return rows.map((row) => ({
    goodsIssueLineId: row.goods_issue_line_id, lotId: row.lot_id, issuedAt: row.issued_at,
    issueQty: new Prisma.Decimal(row.issue_qty), uomId: row.uom_id, issueStatusCode: row.status_code, cancelled: row.cancelled,
    requestTypeCode: row.request_type_code, workOrderId: row.work_order_id, workOrderNo: row.work_order_no,
    sourceWarehouseId: row.source_warehouse_id, destinationLocationId: row.destination_location_id,
    transfer: row.transfer_work_order_id === null || row.transfer_work_order_no === null || row.transfer_qty === null || row.transfer_at === null
      ? null
      : { workOrderId: row.transfer_work_order_id, workOrderNo: row.transfer_work_order_no, qty: new Prisma.Decimal(row.transfer_qty), at: row.transfer_at },
    returned: new Prisma.Decimal(row.returned),
  }));
}
