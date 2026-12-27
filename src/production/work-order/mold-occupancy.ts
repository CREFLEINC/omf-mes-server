import { Prisma } from '@prisma/client';
import { ConflictException } from '../../common/errors';
import { RELEASED_WORK_ORDER_STATUSES } from '../../core/work-order';
import { lockResourcePlants } from './equipment-occupancy';

export const MOLD_DOUBLE_BOOKED = 'MOLD_DOUBLE_BOOKED';

/**
 * 금형 하나는 같은 시간에 한 라인에만 걸린다(사용자 2026-12-02). 같은 라인 안의 겹침은 막지 않는다 — 라인 단위 일괄 적용이 한 교대의 여러 공정에 같은 금형을 넣는다.
 * 라인이 빈 W/O 는 어느 라인에서 돌지 몰라 라인이 있는 상대와는 다른 라인으로 보고, 둘 다 비면 막지 않는다.
 * 잠금은 설비와 같은 자물쇠(`lockEquipmentOccupancy`)다 — 점유를 만드는 경로가 이미 그것을 행 잠금보다 먼저 잡는다.
 */
export function otherLineWhere(lineId: bigint | null): Prisma.work_orderWhereInput {
  return lineId === null
    ? { production_line_id: { not: null } }
    : { OR: [{ production_line_id: null }, { production_line_id: { not: lineId } }] };
}

export function moldWhere(ids: bigint[]): Prisma.work_orderWhereInput {
  return { OR: [{ planned_mold_id: { in: ids } }, { work_order_resource_assignment: { some: { resource_type_code: 'MOLD', mold_id: { in: ids } } } }] };
}

const moldSelect = { planned_mold_id: true, work_order_resource_assignment: { where: { resource_type_code: 'MOLD' }, select: { mold_id: true } } } as const;

export function moldIdsOf(row: Prisma.work_orderGetPayload<{ select: typeof moldSelect }>): bigint[] {
  return [...new Set([row.planned_mold_id, ...row.work_order_resource_assignment.map((resource) => resource.mold_id)])]
    .filter((id): id is bigint => id !== null);
}

export async function assertMoldOccupancy(tx: Prisma.TransactionClient, workOrderId: number | bigint): Promise<void> {
  const row = await tx.work_order.findUniqueOrThrow({
    where: { work_order_id: BigInt(workOrderId) },
    select: { work_order_id: true, status_code: true, production_line_id: true, planned_start_at: true, planned_end_at: true, ...moldSelect },
  });
  const ids = moldIdsOf(row);
  const { planned_start_at: start, planned_end_at: end } = row;
  if (RELEASED_WORK_ORDER_STATUSES.includes(row.status_code) || ids.length === 0 || start === null || end === null || start >= end) return;
  await lockResourcePlants(tx, 'mold', ids);
  const rival = await tx.work_order.findFirst({
    where: { AND: [
      { work_order_id: { not: row.work_order_id }, status_code: { notIn: RELEASED_WORK_ORDER_STATUSES }, planned_start_at: { lt: end }, planned_end_at: { gt: start } },
      moldWhere(ids), otherLineWhere(row.production_line_id),
    ] },
    select: { work_order_id: true, work_order_no: true, production_line_id: true, planned_start_at: true, planned_end_at: true, ...moldSelect },
    orderBy: { work_order_id: 'asc' },
  });
  if (rival === null) return;
  const moldId = moldIdsOf(rival).find((id) => ids.includes(id)) as bigint;
  throw new ConflictException(null, `같은 시간에 다른 라인의 작업지시(${rival.work_order_no})가 이 금형을 씁니다. 금형이나 시간을 바꾸세요.`, {
    code: MOLD_DOUBLE_BOOKED,
    meta: {
      field: 'plannedMoldId',
      moldId: Number(moldId),
      workOrderId: Number(rival.work_order_id),
      workOrderNo: rival.work_order_no,
      // 라인이 빈 상대는 칸을 뺀다.
      ...(rival.production_line_id === null ? {} : { productionLineId: Number(rival.production_line_id) }),
      plannedStartAt: (rival.planned_start_at as Date).toISOString(),
      plannedEndAt: (rival.planned_end_at as Date).toISOString(),
    },
  });
}
