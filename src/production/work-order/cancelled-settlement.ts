import { Prisma } from '@prisma/client';

import { ISSUE_REQUEST_PATH, WORK_ORDER_ISSUE_POSTED } from '../../core/material-issue/work-order-issues';

/**
 * 자재 정산이 남은 취소 W/O(사용자 결정 2026-12-20) — 취소됐고 최종 마감 전이며, 이 W/O 로 나간 자재(출고 또는 받은 이관)가 있다.
 * 자재가 나간 채 취소할 수 있어, 최종 마감(`:finalize`·자동)이 반납·폐기한 양을 ERP 로 보낸다. 관리웹 최종 마감·목록·자동 러너가
 * 같은 조건을 쓴다. 연동 W/O(`isTrackingWorkOrder`)는 뺀다 — 소모를 실적 때 보낸다. `workOrderIds` 를 주면 그 안에서만 찾는다.
 */
export async function unsettledCancelled(db: Pick<Prisma.TransactionClient, '$queryRaw'>, workOrderIds?: readonly bigint[]): Promise<bigint[]> {
  if (workOrderIds?.length === 0) return [];
  const rows = await db.$queryRaw<{ work_order_id: bigint }[]>`
    SELECT w.work_order_id FROM production.work_order w
      LEFT JOIN planning.production_plan p ON p.production_plan_id = w.production_plan_id
     WHERE w.status_code = 'CANCELLED' AND (p.created_automatically IS NOT TRUE OR w.work_order_type_code = 'REWORK')
       ${workOrderIds === undefined ? Prisma.empty : Prisma.sql`AND w.work_order_id = ANY(${[...workOrderIds]}::bigint[])`}
       AND NOT EXISTS (SELECT 1 FROM production.work_order_final_close f WHERE f.work_order_id = w.work_order_id)
       AND (EXISTS (SELECT 1 FROM logistics.goods_issue_line gil ${ISSUE_REQUEST_PATH}
                     WHERE mir.work_order_id = w.work_order_id AND ${WORK_ORDER_ISSUE_POSTED})
         OR EXISTS (SELECT 1 FROM production.work_order_close_adjustment a
                     WHERE a.to_work_order_id = w.work_order_id AND a.kind_code = 'TRANSFER' AND a.cancelled_at IS NULL))`;
  return rows.map((row) => row.work_order_id);
}
