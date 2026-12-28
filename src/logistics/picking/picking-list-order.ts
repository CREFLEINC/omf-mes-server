import { Prisma } from '@prisma/client';

import type { PickingOrderQuery } from './picking-query.service';
import { ordersWithoutStock } from './whole-lot/stock-availability';

type Db = Prisma.TransactionClient;
type Progress = NonNullable<PickingOrderQuery['progress']>;

interface OrderedRow {
  picking_order_id: bigint; source_document_id: bigint; warehouse_id: bigint; status_code: string;
  whole_lot: boolean; item_level: boolean; has_pick: boolean;
}

/** 지시서 칸만으로 거르는 진행 상태 — 끝나지 않은 것(REGISTERED) · 출고를 마친 것(POSTED). */
export function progressWhere(progress: Progress | undefined): Prisma.picking_orderWhereInput {
  if (progress === undefined) return {};
  if (progress === 'ALL') return { status_code: { in: ['REGISTERED', 'POSTED'] } };
  return { status_code: progress === 'DONE' ? 'POSTED' : 'REGISTERED' };
}

/** 요청 · W/O · 재고를 읽어야 거르거나 줄 세우는 조건이 있는가. 없으면 목록은 지시서 칸만으로 읽는다. */
export function needsRequestOrder(query: PickingOrderQuery): boolean {
  return query.sort === 'due' || query.dueFrom !== undefined || query.dueTo !== undefined || wordOf(query.q) !== undefined || wordOf(query.lineQ) !== undefined
    || query.progress === 'PICKING' || query.progress === 'NO_STOCK' || query.progress === 'WAITING';
}

/**
 * `where` 에 맞는 지시서 가운데 납기 · 검색어 · 진행 상태에 맞는 것의 id 를 줄 세워 준다(창고 POP 「출고 요청」 · 사용자 승인 2026-12-26).
 * 지시서는 요청을 관계로 갖지 않아(원천이 여럿) SQL 로 잇는다. 「재고 없음」은 재고를 나눠 봐야 알아 SQL 로 못 거른다 — 그래서 쪽은
 * 부른 쪽이 자른다.
 */
export async function orderedPickingIds(
  db: Db, where: Prisma.picking_orderWhereInput, query: PickingOrderQuery, toWarehouseId?: bigint,
): Promise<bigint[]> {
  const scope = await db.picking_order.findMany({ where, select: { picking_order_id: true } });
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
     ORDER BY ${query.sort === 'due' ? DUE_ORDER : DEFAULT_ORDER}`;
  return (await inProgress(db, rows, query.progress)).map((row) => row.picking_order_id);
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
  if (progress !== 'NO_STOCK' && progress !== 'WAITING') return rows;
  const empty = await ordersWithoutStock(db, rows);
  return rows.filter((row) => empty.has(row.picking_order_id) === (progress === 'NO_STOCK'));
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
