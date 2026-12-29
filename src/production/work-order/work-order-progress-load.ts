import { Prisma } from '@prisma/client';

import { PRODUCED_LOT_TYPES, liveAllocatedSumSqlText } from '../../core/lot';
import { closeTolerancePct } from './close-tolerance';
import { VarianceReasonBasis } from './completion';
import { ACTIVE_RESULT_WHERE, WorkOrderProgressView, progressOf } from './work-order-progress';

type ProgressRow = Pick<Prisma.work_orderGetPayload<object>, 'work_order_id' | 'order_qty' | 'status_code' | 'planned_end_at' | 'completed_at'>;

/**
 * W/O 한 건의 실적 누계 — 상세(`withProgress`)와 실적 등록·정정 응답이 같이 쓴다.
 * ⛔ `status_code` 로 거르지 않는다 — `PRODUCTION_RESULT_STATUS` 그룹이 폐기돼 거를 값이 없다.
 * 대신 정정된 원본을 합에서 «뺀다» — 정정본은 대체값이고 잎만 센다(`ACTIVE_RESULT_WHERE`).
 */
export async function workOrderProgressOf(
  db: Pick<Prisma.TransactionClient, 'production_result' | '$queryRaw'>,
  row: ProgressRow,
  reasonBasis?: VarianceReasonBasis,
): Promise<WorkOrderProgressView> {
  const { _sum } = await db.production_result.aggregate({
    where: { work_order_id: row.work_order_id, ...ACTIVE_RESULT_WHERE },
    _sum: { good_qty: true, defect_qty: true, hold_qty: true, scrap_qty: true, rework_qty: true },
  });
  const tolerancePct = await closeTolerancePct(db, row.work_order_id);
  return progressOf({ orderQty: row.order_qty, statusCode: row.status_code, plannedEndAt: row.planned_end_at, completedAt: row.completed_at, sums: _sum, tolerancePct, now: new Date(), reasonBasis });
}

/**
 * 실적 등록·정정이 «같은 트랜잭션»에서 방금 쓴 실적까지 센 누계 — 화면이 저장 뒤 W/O 를 따로 다시 읽는 틈 없이
 * 마감 단추를 판단한다(첫 LOT 에 지시 수량을 다 넣어도 마감이 안 뜨던 일 · W/O 20, 12-08).
 */
export async function workOrderProgressWithin(
  tx: Pick<Prisma.TransactionClient, 'production_result' | 'work_order' | '$queryRaw'>,
  workOrderId: bigint,
): Promise<WorkOrderProgressView> {
  const row = await tx.work_order.findUniqueOrThrow({
    where: { work_order_id: workOrderId },
    select: { work_order_id: true, order_qty: true, status_code: true, planned_end_at: true, completed_at: true },
  });
  return workOrderProgressOf(tx, row);
}

/** 이 W/O 의 실적이 담겼는데 다 차지 않았고 완료도 안 한 생산 LOT 이 있는가 — 앞 W/O 에서 이어받은 LOT 도 센다. */
export async function hasUnfilledLot(db: Pick<Prisma.TransactionClient, '$queryRaw'>, workOrderId: bigint): Promise<boolean> {
  const [row] = await db.$queryRaw<{ yes: boolean }[]>`
    SELECT EXISTS (
      SELECT 1 FROM trace.lot l
       WHERE l.lot_id IN (SELECT a.lot_id FROM production.production_result_lot_allocation a
                            JOIN production.production_result r ON r.production_result_id = a.production_result_id
                           WHERE r.work_order_id = ${workOrderId})
         AND l.lot_type_code = ANY(${PRODUCED_LOT_TYPES}::text[]) AND l.lifecycle_status_code = 'ACTIVE' AND l.completed_at IS NULL
         AND ${Prisma.raw(liveAllocatedSumSqlText('l.lot_id'))} > 0
         AND ${Prisma.raw(liveAllocatedSumSqlText('l.lot_id'))} < l.initial_qty) AS yes`;
  return row.yes;
}
