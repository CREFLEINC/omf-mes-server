import { Prisma } from '@prisma/client';

import { localDate } from '../../planning/production-plan/plan-window';
import { DerivedRow } from './material-issue-request-derived';

/**
 * 출고 완료일(피처 021 FR-023) — 출고로 다 나간 요청(POSTED)은 마지막 출고 전표(전기·취소 아님)의 원장 업무일,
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
       AND gi.status_code = 'POSTED' AND gi.cancelled_at IS NULL AND it.reversal_of_transaction_id IS NULL
     GROUP BY po.source_document_id`;
  const dateOf = new Map(dates.map((row) => [row.request_id, row.business_date.toISOString().slice(0, 10)]));
  return new Map(rows.map((row) => {
    if (row.status_code === 'POSTED') return [row.material_issue_request_id, dateOf.get(row.material_issue_request_id) ?? null];
    if (row.closed_at === null) return [row.material_issue_request_id, null];
    const timezone = row.source_warehouse?.plant.timezone_code ?? row.work_order?.production_plan?.production_order.plant.timezone_code ?? 'UTC';
    return [row.material_issue_request_id, localDate(row.closed_at, timezone)];
  }));
}
