import { Prisma } from '@prisma/client';

import { ISSUE_REQUEST_PATH } from '../../core/material-issue/work-order-issues';
import { ATTRIBUTION, AttributionCode } from './material-return.constants';

/**
 * 반납 귀속(피처 019 research R-2) — 반납 LOT 마다 「가장 최근 W/O 출고 라인」과 그 LOT 을 지금 가진 W/O, 반납 가능 양.
 *
 * - 출고 → W/O 경로: core 공용 조각 `ISSUE_REQUEST_PATH`(`core/material-issue/work-order-issues.ts` · 017·020 과 같다). 피킹 지시는 출고 요청 하나 = W/O 하나이고 부분 출고는 분할 LOT 이
 *   되므로(008) 현장에 나간 LOT 하나는 W/O 하나의 것이다.
 * - 가장 최근 = 전기된(취소 안 된) W/O 경로 라인 중 출고 시각, 같으면 라인 id 가 가장 늦은 것.
 * - LOT 전체의 반납 가능 양 = 그 라인 수량 − `goods_issue_line_id` 가 그 라인인 반납 줄 합(귀속 없음 줄 포함 — 그 출고 뒤의 반납이다).
 *   가진 W/O 마다의 상한은 `holdingCaps`.
 * - W/O 자재 넘김(사용자 결정 2026-12-10 · #489): 그 출고 뒤에 LOT 을 넘기면 보낸 W/O 와 받은 W/O 가 «함께» 가진다 —
 *   보낸 W/O 는 출고 − 보낸 양, 받은 W/O 는 받은 양(− 또 넘긴 양). 가진 W/O 마다 반납 가능 양은 가진 양 − 그 W/O 귀속 반납이고,
 *   LOT 하나를 반납하면 가장 늦게 받은 W/O 부터 나눠 귀속한다(`holdingsOf` 순서). 재고가 나온 자리(출고 창고·도착 위치)는 출고 라인 그대로다.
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
  /** 그 출고 뒤의 살아 있는 넘김 — 등록 순서. */
  transfers: IssueTransfer[];
  /** 그 출고 라인에 걸린 반납 줄 합 — 귀속 W/O 마다(귀속 없음은 `workOrderId: null`). `autoQty` 는 그 가운데 투입 스캔이 봉지를 맞바꾸며 넣은 양. */
  returns: { workOrderId: bigint | null; qty: Prisma.Decimal; autoQty?: Prisma.Decimal }[];
  /** 그 출고 뒤 POP 현장 반납(취소 안 된 것) 합 — W/O 마다. 창고 반납이 이 W/O 에 먼저 붙는다(omf-all-around#514). */
  fieldReturns: { workOrderId: bigint; qty: Prisma.Decimal }[];
}

/** 넘김 한 건 — 보낸 W/O 에서 받은 W/O 로. */
export interface IssueTransfer { fromWorkOrderId: bigint; toWorkOrderId: bigint; toWorkOrderNo: string; qty: Prisma.Decimal; at: Date }

/** 그 LOT 을 지금 가진 W/O 하나와 가진 양 — 귀속 대상이자 반납 가능 양의 기준. `since` 는 가지게 된 시각. */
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

/**
 * 지금 가진 W/O 들 — 출고 W/O 가 출고량으로 시작하고 넘김마다 보낸 W/O 에서 빼 받은 W/O 에 더한다. 가진 양 > 0 인 것만,
 * 가장 늦게 가지게 된 W/O 가 앞이고 출고 W/O 가 맨 뒤다(LOT 하나를 반납하면 이 순서로 나눠 귀속한다).
 */
export function holdingsOf(issue: WorkOrderIssue): Holding[] {
  const held = new Map<bigint, Holding>([[issue.workOrderId, { workOrderId: issue.workOrderId, workOrderNo: issue.workOrderNo, qty: issue.issueQty, since: issue.issuedAt }]]);
  for (const t of issue.transfers) {
    const from = held.get(t.fromWorkOrderId);
    if (from !== undefined) held.set(t.fromWorkOrderId, { ...from, qty: from.qty.minus(t.qty) });
    const to = held.get(t.toWorkOrderId);
    held.set(t.toWorkOrderId, to === undefined
      ? { workOrderId: t.toWorkOrderId, workOrderNo: t.toWorkOrderNo, qty: t.qty, since: t.at }
      : { ...to, qty: to.qty.plus(t.qty), since: t.at });
  }
  const last = (h: Holding) => (h.workOrderId === issue.workOrderId ? 1 : 0);
  return [...held.values()].filter((h) => h.qty.greaterThan(0))
    // 같은 시각이면 W/O id 역순 — W/O 로 찾기 SQL(`openLotsSql`)의 순서와 같다.
    .sort((a, b) => last(a) - last(b) || b.since.getTime() - a.since.getTime() || (a.workOrderId < b.workOrderId ? 1 : -1));
}

/** 가진 W/O 하나의 LOT 상한. */
export interface HoldingCap {
  holding: Holding; cap: Prisma.Decimal;
  /** 이 W/O(최종 마감)가 떠안은 귀속 없음 반납 — 품목 여지도 이만큼만 뺀다. 마감 아니면 0. */
  absorbed: Prisma.Decimal;
}

/**
 * 가진 W/O 마다 LOT 상한 = 가진 양 − 그 W/O 귀속 반납. 귀속 없음 반납(최종 마감 뒤)은 마감 W/O 들이 `holdingsOf` 순서로
 * 나눠 진다 — 마감 W/O 가 둘이어도 한 번만 뺀다(반납 등록이 같은 순서로 몫을 나눈다). 모두 합쳐도 출고량 − 그 라인 반납 전부를
 * 넘지 않게 같은 순서로 자른다. W/O 로 찾기 SQL(`return-work-orders.ts` `openLotsSql`)이 같은 규칙을 건다.
 */
export function holdingCaps(issue: WorkOrderIssue, holdings: readonly Holding[], finalized: ReadonlySet<bigint>): HoldingCap[] {
  const sum = (rows: IssueCandidate['returns']) => rows.reduce((acc, row) => acc.plus(row.qty), ZERO);
  let unattributed = sum(issue.returns.filter((row) => row.workOrderId === null));
  let left = returnableQty(issue.issueQty, sum(issue.returns));
  return holdings.map((holding) => {
    const own = sum(issue.returns.filter((row) => row.workOrderId === holding.workOrderId));
    const absorbed = finalized.has(holding.workOrderId) ? Prisma.Decimal.min(unattributed, returnableQty(holding.qty, own)) : ZERO;
    unattributed = unattributed.minus(absorbed);
    const cap = Prisma.Decimal.min(returnableQty(holding.qty, own.plus(absorbed)), left);
    left = left.minus(cap);
    return { holding, cap, absorbed };
  });
}

function sumByWorkOrder(rows: readonly { work_order_id: bigint; qty: Prisma.Decimal | null }[]): IssueCandidate['fieldReturns'] {
  const sums = new Map<bigint, Prisma.Decimal>();
  for (const row of rows) sums.set(row.work_order_id, (sums.get(row.work_order_id) ?? ZERO).plus(row.qty ?? 0));
  return [...sums].map(([workOrderId, qty]) => ({ workOrderId, qty }));
}

/**
 * 현장 반납 중 아직 창고 반납이 붙지 않은 양 — 그 W/O 현장 반납 − 그 W/O 귀속 창고 반납(0 아래는 0). 자동 반납은 현장 반납을 받은 것이 아니라 빼지 않는다.
 * 현장 반납은 반납할 W/O 를 사람이 정한 기록이라, W/O 를 고르지 않은 창고 반납도 이 양만큼은 그 W/O 에 먼저 붙인다(omf-all-around#514).
 */
export function fieldReturnPending(issue: Pick<IssueCandidate, 'fieldReturns' | 'returns'>, workOrderId?: bigint): Prisma.Decimal {
  // LOT 스캔은 W/O 마다 0 아래를 자른 뒤 합친다 — 다른 W/O 의 초과 입고가 남은 반납을 지우지 않는다(사용자 결정 2026-12-25 · #1855).
  if (workOrderId === undefined) return issue.fieldReturns.reduce((sum, row) => sum.plus(fieldReturnPending(issue, row.workOrderId)), ZERO);
  const field = issue.fieldReturns.find((row) => row.workOrderId === workOrderId)?.qty ?? ZERO;
  const received = issue.returns.filter((row) => row.workOrderId === workOrderId).reduce((acc, row) => acc.plus(row.qty).minus(row.autoQty ?? ZERO), ZERO);
  return returnableQty(field, received);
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
  goods_issue_line_id: bigint; lot_id: bigint; issued_at: Date; issue_created_at: Date; issue_qty: Prisma.Decimal; uom_id: bigint;
  status_code: string; cancelled: boolean; request_type_code: string | null; work_order_id: bigint | null;
  work_order_no: string | null; source_warehouse_id: bigint; destination_location_id: bigint | null;
}

/**
 * 그 LOT 들이 실린 출고 라인 전부(경로를 따라 요청 유형·W/O 를 붙인다) — 고르기는 `latestWorkOrderIssues`.
 * 넘김은 출고 전표 «등록» 시각 뒤의 것만 그 출고에 붙인다 — 출고 시각(`issued_at`)은 현장이 보낸 값이라 서버 시각인 넘김 등록 시각과
 * 견줄 수 없다. 다시 출고된 LOT 은 그 전 출고 때의 넘김을 보지 않는다.
 */
export async function issueCandidates(db: Db, lotIds: readonly bigint[]): Promise<IssueCandidate[]> {
  if (lotIds.length === 0) return [];
  const ids = [...new Set(lotIds)];
  const rows = await db.$queryRaw<CandidateRow[]>`
    SELECT gil.goods_issue_line_id, gil.lot_id, gi.issued_at, gi.created_at AS issue_created_at, gil.issue_qty, gil.uom_id, gi.status_code,
           (gi.cancelled_at IS NOT NULL) AS cancelled, mir.request_type_code, mir.work_order_id, wo.work_order_no,
           gi.source_warehouse_id,
           CASE WHEN gi.destination_type_code = 'LOCATION' THEN gi.destination_id END AS destination_location_id
      FROM logistics.goods_issue_line gil ${ISSUE_REQUEST_PATH}
      LEFT JOIN production.work_order wo ON wo.work_order_id = mir.work_order_id
     WHERE gil.lot_id = ANY(${ids}::bigint[])`;
  if (rows.length === 0) return [];
  const [transfers, returns, fieldReturns] = await Promise.all([
    db.$queryRaw<{ lot_id: bigint; work_order_id: bigint; to_work_order_id: bigint; to_work_order_no: string; qty: Prisma.Decimal | null; created_at: Date }[]>`
      SELECT t.lot_id, t.work_order_id, t.to_work_order_id, w.work_order_no AS to_work_order_no, t.qty, t.created_at
        FROM production.work_order_close_adjustment t JOIN production.work_order w ON w.work_order_id = t.to_work_order_id
       WHERE t.lot_id = ANY(${ids}::bigint[]) AND t.kind_code = 'TRANSFER' AND t.cancelled_at IS NULL
       ORDER BY t.work_order_close_adjustment_id`,
    db.$queryRaw<{ goods_issue_line_id: bigint; work_order_id: bigint | null; qty: Prisma.Decimal; auto_qty: Prisma.Decimal | null }[]>`
      SELECT r.goods_issue_line_id, r.work_order_id, SUM(r.return_qty) AS qty,
             SUM(r.return_qty) FILTER (WHERE m.auto_consumption_id IS NOT NULL) AS auto_qty
        FROM production.material_return_line r JOIN production.material_return m ON m.material_return_id = r.material_return_id
       WHERE r.goods_issue_line_id = ANY(${rows.map((row) => row.goods_issue_line_id)}::bigint[])
       GROUP BY r.goods_issue_line_id, r.work_order_id`,
    db.$queryRaw<{ lot_id: bigint; work_order_id: bigint; qty: Prisma.Decimal | null; created_at: Date }[]>`
      SELECT f.lot_id, f.work_order_id, f.qty, f.created_at FROM production.work_order_close_adjustment f
       WHERE f.lot_id = ANY(${ids}::bigint[]) AND f.kind_code = 'FIELD_RETURN' AND f.cancelled_at IS NULL`,
  ]);
  // 목록은 LOT 을 수천 개 넘긴다 — 줄마다 전부를 훑지 않게 먼저 나눈다.
  const transfersOf = grouped(transfers, (t) => t.lot_id);
  const returnsOf = grouped(returns, (r) => r.goods_issue_line_id);
  const fieldReturnsOf = grouped(fieldReturns, (f) => f.lot_id);
  return rows.map((row) => ({
    goodsIssueLineId: row.goods_issue_line_id, lotId: row.lot_id, issuedAt: row.issued_at,
    issueQty: new Prisma.Decimal(row.issue_qty), uomId: row.uom_id, issueStatusCode: row.status_code, cancelled: row.cancelled,
    requestTypeCode: row.request_type_code, workOrderId: row.work_order_id, workOrderNo: row.work_order_no,
    sourceWarehouseId: row.source_warehouse_id, destinationLocationId: row.destination_location_id,
    transfers: (transfersOf.get(row.lot_id) ?? []).filter((t) => t.created_at > row.issue_created_at).map((t) => ({
      fromWorkOrderId: t.work_order_id, toWorkOrderId: t.to_work_order_id, toWorkOrderNo: t.to_work_order_no,
      qty: new Prisma.Decimal(t.qty ?? 0), at: t.created_at,
    })),
    returns: (returnsOf.get(row.goods_issue_line_id) ?? [])
      .map((r) => ({ workOrderId: r.work_order_id, qty: new Prisma.Decimal(r.qty), autoQty: new Prisma.Decimal(r.auto_qty ?? 0) })),
    fieldReturns: sumByWorkOrder((fieldReturnsOf.get(row.lot_id) ?? []).filter((f) => f.created_at > row.issue_created_at)),
  }));
}

function grouped<T>(rows: readonly T[], keyOf: (row: T) => bigint): Map<bigint, T[]> {
  const groups = new Map<bigint, T[]>();
  for (const row of rows) groups.set(keyOf(row), [...(groups.get(keyOf(row)) ?? []), row]);
  return groups;
}
