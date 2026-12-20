import { Prisma } from '@prisma/client';

import { localDate } from '../../planning/production-plan/plan-window';
import { DerivedRow } from './material-issue-request-derived';

/**
 * 출고 완료일(피처 021 FR-023) — 출고로 다 나간 요청(POSTED)은 마지막 출고 전표(취소가 끝난 것은 뺀다)의 원장 업무일,
 * W/O 취소·마감 정리 등으로 닫힌 요청(closed_at)은 그 시각의 공장 현지 날짜, 그 밖은 null. 한 쪽을 한 질의로 읽는다.
 */
export async function issueCompletedDates(db: Prisma.TransactionClient, rows: readonly DerivedRow[]): Promise<Map<bigint, string | null>> {
  const posted = rows.filter((row) => row.status_code === 'POSTED').map((row) => row.material_issue_request_id);
  const dates = posted.length === 0 ? [] : await db.$queryRaw<{ request_id: bigint; business_date: Date }[]>`
    SELECT po.source_document_id AS request_id, max(it.business_date) AS business_date
      FROM logistics.picking_order po
      JOIN logistics.goods_issue gi ON gi.source_document_type_code = 'PICKING_ORDER' AND gi.source_document_id = po.picking_order_id
      JOIN inventory.inventory_transaction it ON it.source_document_type_code = 'GOODS_ISSUE' AND it.source_document_id = gi.goods_issue_id
     WHERE po.source_document_type_code = 'MATERIAL_ISSUE_REQUEST' AND po.source_document_id = ANY(${posted}::bigint[])
       AND gi.status_code IN ('POSTED', 'CANCEL_REQUESTED') AND gi.cancelled_at IS NULL AND it.reversal_of_transaction_id IS NULL
     GROUP BY po.source_document_id`;
  const dateOf = new Map(dates.map((row) => [row.request_id, row.business_date.toISOString().slice(0, 10)]));
  return new Map(rows.map((row) => {
    if (row.status_code === 'POSTED') return [row.material_issue_request_id, dateOf.get(row.material_issue_request_id) ?? null];
    if (row.closed_at === null) return [row.material_issue_request_id, null];
    const timezone = row.source_warehouse?.plant.timezone_code ?? row.work_order?.production_plan?.production_order.plant.timezone_code ?? 'UTC';
    return [row.material_issue_request_id, localDate(row.closed_at, timezone)];
  }));
}

/**
 * 출고 완료일을 SQL 로 푼 요청 집합(위와 같은 규칙) — `scope` 로 고른 요청마다 `id`·`completed_date`(없으면 null).
 */
function keyedByCompletedDate(scope: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`
    SELECT r.material_issue_request_id AS id,
           CASE WHEN r.status_code = 'POSTED' THEN (
                  SELECT max(it.business_date) FROM logistics.picking_order po
                    JOIN logistics.goods_issue gi ON gi.source_document_type_code = 'PICKING_ORDER' AND gi.source_document_id = po.picking_order_id
                    JOIN inventory.inventory_transaction it ON it.source_document_type_code = 'GOODS_ISSUE' AND it.source_document_id = gi.goods_issue_id
                   WHERE po.source_document_type_code = 'MATERIAL_ISSUE_REQUEST' AND po.source_document_id = r.material_issue_request_id
                     AND gi.status_code IN ('POSTED', 'CANCEL_REQUESTED') AND gi.cancelled_at IS NULL AND it.reversal_of_transaction_id IS NULL)
                WHEN r.closed_at IS NOT NULL THEN (r.closed_at AT TIME ZONE COALESCE(sp.timezone_code, wp.timezone_code, 'UTC'))::date
           END AS completed_date
      FROM logistics.material_issue_request r
      LEFT JOIN mdm.warehouse sw ON sw.warehouse_id = r.source_warehouse_id
      LEFT JOIN mdm.plant sp ON sp.plant_id = sw.plant_id
      LEFT JOIN production.work_order wo ON wo.work_order_id = r.work_order_id
      LEFT JOIN planning.production_plan pp ON pp.production_plan_id = wo.production_plan_id
      LEFT JOIN planning.production_order pord ON pord.production_order_id = pp.production_order_id
      LEFT JOIN mdm.plant wp ON wp.plant_id = pord.plant_id
     WHERE ${scope}`;
}

/**
 * 출고 완료일 정렬(피처 021 FR-023a) — 쪽 하나의 요청 id 를 낸다. 날짜 없는 요청은 방향과 상관없이 맨 뒤, 같은 날은
 * id 역순 — 쪽을 넘겨도 순서가 이어진다. `ids` 는 지금 조건에 맞는 요청 전부다.
 */
export async function idsByIssueCompletedDate(
  db: Prisma.TransactionClient,
  input: { ids: readonly bigint[]; direction: 'asc' | 'desc'; skip: number; take: number },
): Promise<bigint[]> {
  if (input.ids.length === 0) return [];
  const direction = input.direction === 'asc' ? Prisma.sql`ASC` : Prisma.sql`DESC`;
  const keyed = keyedByCompletedDate(Prisma.sql`r.material_issue_request_id = ANY(${[...input.ids]}::bigint[])`);
  const rows = await db.$queryRaw<{ id: bigint }[]>`
    WITH keyed AS (${keyed})
    SELECT id FROM keyed ORDER BY completed_date ${direction} NULLS LAST, id DESC
     LIMIT ${input.take} OFFSET ${input.skip}`;
  return rows.map((row) => row.id);
}

/**
 * 출고 완료일 조건(피처 021 FR-023b) — 그 날 출고 완료된 요청 id. 완료일이 생길 수 있는 요청(POSTED 이거나 닫힘)만 본다.
 */
export async function idsCompletedOn(db: Prisma.TransactionClient, date: string): Promise<bigint[]> {
  const keyed = keyedByCompletedDate(Prisma.sql`(r.status_code = 'POSTED' OR r.closed_at IS NOT NULL)`);
  const rows = await db.$queryRaw<{ id: bigint }[]>`
    WITH keyed AS (${keyed})
    SELECT id FROM keyed WHERE completed_date = ${date}::date`;
  return rows.map((row) => row.id);
}
