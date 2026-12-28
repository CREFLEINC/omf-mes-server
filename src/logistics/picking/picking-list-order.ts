import { Prisma } from '@prisma/client';

import { OrderReceipt, SENT_TO_OTHER_WAREHOUSE, orderReceipts } from './order-receipt';
import type { PickingOrderQuery } from './picking-query.service';
import { ordersWithoutStock } from './whole-lot/stock-availability';

type Db = Prisma.TransactionClient;
type Progress = NonNullable<PickingOrderQuery['progress']>;

interface OrderedRow {
  picking_order_id: bigint; source_document_id: bigint; warehouse_id: bigint; status_code: string;
  whole_lot: boolean; item_level: boolean; has_pick: boolean;
}

/** 받을 것이 남은 지시서(`waitingReceipts`). */
export type WaitingReceipts = ReadonlyMap<bigint, OrderReceipt>;

const RECEIPT_PROGRESS: readonly (Progress | undefined)[] = ['NOT_RECEIVED', 'IN_TRANSIT', 'PARTIAL', 'RECEIVED'];

/** 수령을 읽어야 거르거나 줄 세우는 조건이 있는가. */
export function needsReceipts(query: PickingOrderQuery): boolean {
  return query.sort === 'due' || RECEIPT_PROGRESS.includes(query.progress);
}

/** 수령 상태로 거르는 범위 — 받을 것이 남은 것은 늘 적어 id 로 좁힌다. 이동 중과 일부 수령은 `inProgress` 가 가른다. */
export function receiptWhere(progress: Progress | undefined, waiting: WaitingReceipts): Prisma.picking_orderWhereInput {
  const ids = [...waiting.keys()];
  if (progress === 'RECEIVED') return { picking_order_id: { notIn: ids } };
  if (!RECEIPT_PROGRESS.includes(progress)) return {};
  return { OR: [{ status_code: 'REGISTERED' }, { picking_order_id: { in: ids } }] };
}

/** 지시서 칸만으로 거르는 진행 상태 — 끝나지 않은 것(REGISTERED) · 출고를 마친 것(POSTED). 수령 상태는 `receiptWhere` 가 더 좁힌다. */
export function progressWhere(progress: Progress | undefined): Prisma.picking_orderWhereInput {
  if (progress === undefined) return {};
  if (progress === 'RECEIVED') return { status_code: 'POSTED' };
  if (progress === 'ALL' || RECEIPT_PROGRESS.includes(progress)) return { status_code: { in: ['REGISTERED', 'POSTED'] } };
  return { status_code: progress === 'DONE' ? 'POSTED' : 'REGISTERED' };
}

/** 요청 · W/O · 재고를 읽어야 거르거나 줄 세우는 조건이 있는가. 없으면 목록은 지시서 칸만으로 읽는다. */
export function needsRequestOrder(query: PickingOrderQuery): boolean {
  return needsReceipts(query) || query.dueFrom !== undefined || query.dueTo !== undefined || wordOf(query.q) !== undefined || wordOf(query.lineQ) !== undefined
    || query.progress === 'PICKING' || query.progress === 'NO_STOCK' || query.progress === 'WAITING';
}

/**
 * `where` 에 맞는 지시서 가운데 납기 · 검색어 · 진행 상태에 맞는 것을 줄 세워 준다(창고 POP 「출고 요청」 · 사용자 승인 2026-12-26).
 * 지시서는 요청을 관계로 갖지 않아(원천이 여럿) SQL 로 잇는다. 「재고 없음」은 재고를 나눠 봐야 알아 SQL 로 못 거른다 — 그래서 쪽은
 * 부른 쪽이 자른다.
 */
export async function orderedPickings(
  db: Db, where: Prisma.picking_orderWhereInput, query: PickingOrderQuery, waiting: WaitingReceipts, toWarehouseId?: bigint,
): Promise<OrderedRow[]> {
  const scope = await db.picking_order.findMany({ where: { AND: [where, receiptWhere(query.progress, waiting)] }, select: { picking_order_id: true } });
  if (scope.length === 0) return [];
  const rows = await db.$queryRaw<OrderedRow[]>`
    SELECT po.picking_order_id, po.source_document_id, po.warehouse_id, po.status_code, po.whole_lot, po.item_level, picks.has_pick
      FROM logistics.picking_order po
      JOIN mdm.warehouse w ON w.warehouse_id = po.warehouse_id
      JOIN mdm.plant p ON p.plant_id = w.plant_id
      LEFT JOIN logistics.material_issue_request r
        ON po.source_document_type_code = 'MATERIAL_ISSUE_REQUEST' AND r.material_issue_request_id = po.source_document_id
      LEFT JOIN production.work_order wo ON wo.work_order_id = r.work_order_id
      LEFT JOIN planning.production_plan pp ON pp.production_plan_id = wo.production_plan_id
      CROSS JOIN LATERAL (SELECT COALESCE(
        (r.required_at AT TIME ZONE p.timezone_code)::date, pp.plan_date,
        (wo.planned_start_at AT TIME ZONE p.timezone_code)::date, r.issue_work_date) AS day) due
      CROSS JOIN LATERAL (SELECT EXISTS (
        SELECT 1 FROM logistics.picking_line pl WHERE pl.picking_order_id = po.picking_order_id AND pl.picked_qty > 0) AS has_pick) picks
     WHERE po.picking_order_id = ANY(${scope.map((row) => row.picking_order_id)}::bigint[])
       ${conditions(query)}
       ${toWarehouseId === undefined ? Prisma.empty
          : Prisma.sql`AND r.destination_location_id IN (SELECT location_id FROM mdm.location WHERE warehouse_id = ${toWarehouseId})`}
     ORDER BY ${query.sort === 'due' ? Prisma.sql`${lateFirst(waiting)}, ${DUE_ORDER}` : DEFAULT_ORDER}`;
  return inProgress(db, rows, query.progress);
}

/** 수령이 늦은 것을 맨 앞에, 많이 늦은 것부터(사용자 결정 2026-12-28). 나머지와 같은 날짜만큼 늦은 것은 뒤 열이 가른다. */
function lateFirst(waiting: WaitingReceipts): Prisma.Sql {
  const late = [...waiting].filter(([, receipt]) => receipt.lateDays > 0);
  return Prisma.sql`COALESCE((${late.map(([, receipt]) => receipt.lateDays)}::int[])[
    array_position(${late.map(([id]) => id)}::bigint[], po.picking_order_id)], 0) DESC`;
}

/** 목록의 기본 순서(`PickingQueryService.urgentFirst`)와 같다 — 조건을 걸어도 순서가 바뀌지 않는다. */
const URGENT = Prisma.sql`(po.status_code = 'REGISTERED' AND COALESCE(r.is_urgent, false)) DESC`;
const DEFAULT_ORDER = Prisma.sql`${URGENT}, po.picking_order_id DESC`;

/** 끝나지 않은 것은 급한 순, 끝난 것은 그 뒤에 최근 납기부터. 끝난 것에는 앞쪽 열이 모두 NULL 이라 뒤쪽 열이 가른다. */
const openOnly = (value: Prisma.Sql) => Prisma.sql`CASE WHEN po.status_code = 'REGISTERED' THEN ${value} END ASC NULLS LAST`;
const DUE_ORDER = Prisma.join([
  Prisma.sql`(po.status_code = 'REGISTERED') DESC`, URGENT,
  openOnly(Prisma.sql`due.day`), openOnly(Prisma.sql`r.required_at`), openOnly(Prisma.sql`wo.planned_start_at`),
  openOnly(Prisma.sql`r.created_at`), openOnly(Prisma.sql`po.picking_order_id`),
  Prisma.sql`due.day DESC NULLS LAST, r.required_at DESC NULLS LAST, wo.planned_start_at DESC NULLS LAST, r.created_at DESC NULLS LAST, po.picking_order_id DESC`,
], ', ');

function conditions(query: PickingOrderQuery): Prisma.Sql {
  const parts: Prisma.Sql[] = [];
  if (query.dueFrom !== undefined) parts.push(Prisma.sql`due.day >= ${query.dueFrom}::date`);
  if (query.dueTo !== undefined) parts.push(Prisma.sql`due.day <= ${query.dueTo}::date`);
  if (query.progress === 'PICKING') parts.push(Prisma.sql`picks.has_pick`);
  if (query.progress === 'NO_STOCK' || query.progress === 'WAITING') parts.push(Prisma.sql`NOT picks.has_pick`);
  if (query.progress === 'RECEIVED') {
    parts.push(Prisma.sql`po.picking_order_id IN (SELECT po.picking_order_id FROM ${SENT_TO_OTHER_WAREHOUSE})`);
  }
  const like = likeOf(query.q);
  if (like !== undefined) parts.push(matches(like));
  const line = likeOf(query.lineQ);
  if (line !== undefined) parts.push(usedBy(Prisma.sql`ln.line_code ILIKE ${line} OR ln.line_name ILIKE ${line} OR ln.name_vi ILIKE ${line}`));
  return parts.length === 0 ? Prisma.empty : Prisma.sql`AND ${Prisma.join(parts, ' AND ')}`;
}

/** 요청 번호 · 요청 품목 · 자재를 쓸 W/O 와 라인. */
function matches(like: string): Prisma.Sql {
  return Prisma.sql`(r.issue_request_no ILIKE ${like}
    OR EXISTS (SELECT 1 FROM logistics.material_issue_request_line rl JOIN mdm.item i ON i.item_id = rl.item_id
                WHERE rl.material_issue_request_id = r.material_issue_request_id AND (i.item_code ILIKE ${like} OR i.item_name ILIKE ${like}))
    OR ${usedBy(Prisma.sql`x.work_order_no ILIKE ${like} OR ln.line_code ILIKE ${like}`)})`;
}

/** 자재를 쓸 W/O(`x`)나 그 라인(`ln`)이 조건에 맞는 요청. W/O 는 응답 `demandWorkOrders` 처럼 요청 머리나 줄에 적힌 것이고, 줄의 취소한 W/O 는 뺀다. */
function usedBy(condition: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`EXISTS (SELECT 1
                 FROM (SELECT r.work_order_id AS id, true AS head UNION ALL SELECT r.demand_work_order_id, true
                       UNION ALL SELECT d.work_order_id, false FROM logistics.material_issue_request_line rl
                         JOIN logistics.material_issue_request_line_demand d ON d.material_issue_request_line_id = rl.material_issue_request_line_id
                        WHERE rl.material_issue_request_id = r.material_issue_request_id) used
                 JOIN production.work_order x ON x.work_order_id = used.id AND (used.head OR x.status_code <> 'CANCELLED')
                 LEFT JOIN mdm.production_line ln ON ln.production_line_id = x.production_line_id
                WHERE ${condition})`;
}

async function inProgress(db: Db, rows: OrderedRow[], progress: Progress | undefined): Promise<OrderedRow[]> {
  if (progress === 'IN_TRANSIT' || progress === 'PARTIAL') {
    const receipts = await orderReceipts(db, rows.map((row) => row.picking_order_id));
    return rows.filter((row) => receipts.get(row.picking_order_id)?.stateCode === progress);
  }
  if (progress !== 'NO_STOCK' && progress !== 'WAITING') return rows;
  const empty = await ordersWithoutStock(db, rows);
  return rows.filter((row) => empty.has(row.picking_order_id) === (progress === 'NO_STOCK'));
}

/** 목록 단추에 보이는 건수 — 진행 상태만 뺀 나머지 조건으로 센다. 나눠 보내는 지시서는 OPEN 과 수령 상태에 함께 든다. */
export interface PickingProgressCounts { NOT_RECEIVED: number; OPEN: number; IN_TRANSIT: number; PARTIAL: number }

export async function progressCountsOf(db: Db, notReceived: readonly OrderedRow[]): Promise<PickingProgressCounts> {
  const receipts = [...(await orderReceipts(db, notReceived.map((row) => row.picking_order_id))).values()];
  const inState = (state: string) => receipts.filter((receipt) => receipt.stateCode === state).length;
  return {
    NOT_RECEIVED: notReceived.length, OPEN: notReceived.filter((row) => row.status_code === 'REGISTERED').length,
    IN_TRANSIT: inState('IN_TRANSIT'), PARTIAL: inState('PARTIAL'),
  };
}

function wordOf(q: string | undefined): string | undefined {
  const word = q?.trim();
  return word ? word : undefined;
}

/** 글자 그대로 찾는 ILIKE 무늬 — `%` · `_` 를 문자로 본다. */
function likeOf(q: string | undefined): string | undefined {
  const word = wordOf(q);
  return word === undefined ? undefined : `%${word.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}
