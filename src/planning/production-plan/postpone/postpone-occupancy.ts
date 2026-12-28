import { Prisma } from '@prisma/client';

import { RELEASED_WORK_ORDER_STATUSES } from '../../../core/work-order';
import { otherEquipmentLineWhere, sameLine } from '../../../production/work-order/equipment-occupancy';
import { MOLD_DOUBLE_BOOKED, moldIdsOf, moldWhere, otherLineWhere } from '../../../production/work-order/mold-occupancy';
import type { PostponeBlocker, PostponeMove } from './postpone-planner';

export const EQUIPMENT_DOUBLE_BOOKED = 'EQUIPMENT_DOUBLE_BOOKED';

interface Booking {
  planId: bigint;
  workOrderId: bigint;
  workOrderNo: string;
  lineId: bigint | null;
  start: Date;
  end: Date;
  equipmentIds: bigint[];
  moldIds: bigint[];
}

const equipmentMessage = (no: string) => `같은 시간에 배정된 작업지시(${no})가 있습니다. 설비 배정 내역을 확인하세요.`;
const moldMessage = (no: string) => `같은 시간에 다른 라인의 작업지시(${no})가 이 금형을 씁니다. 금형이나 시간을 바꾸세요.`;

/**
 * 밀린 W/O 의 새 시각으로 설비·금형 겹침을 본다 — W/O 수정·배포와 같은 규칙(`equipment-occupancy.ts`·`mold-occupancy.ts`)이다.
 * 밀리지 않는 W/O 는 지금 시각으로, 밀리는 W/O 끼리는 둘 다 새 시각으로 견준다. 설비·금형 모두 다른 라인끼리만 본다.
 */
export async function occupancyBlockers(client: Prisma.TransactionClient, moves: readonly PostponeMove[]): Promise<PostponeBlocker[]> {
  const bookings = moves.flatMap((move) => move.workOrders.flatMap((work): Booking[] => {
    const { row, newStart: start, newEnd: end } = work;
    if (RELEASED_WORK_ORDER_STATUSES.includes(row.status_code) || start === null || end === null || start >= end) return [];
    const equipmentIds = [...new Set([row.planned_equipment_id, ...row.work_order_resource_assignment
      .filter((resource) => resource.resource_type_code === 'EQUIPMENT').map((resource) => resource.equipment_id)])]
      .filter((id): id is bigint => id !== null);
    return [{ planId: move.plan.production_plan_id, workOrderId: row.work_order_id, workOrderNo: row.work_order_no,
      lineId: row.production_line_id, start, end, equipmentIds, moldIds: moldIdsOf(row) }];
  }));
  const movingIds = moves.flatMap((move) => move.workOrders.map((work) => work.row.work_order_id));
  const blockers: PostponeBlocker[] = [];
  for (const [index, booking] of bookings.entries()) {
    const overlap = { work_order_id: { notIn: movingIds }, status_code: { notIn: RELEASED_WORK_ORDER_STATUSES },
      planned_start_at: { lt: booking.end }, planned_end_at: { gt: booking.start } };
    const earlier = bookings.slice(0, index).filter((other) => other.start < booking.end && other.end > booking.start);
    if (booking.equipmentIds.length > 0) {
      const ids = booking.equipmentIds;
      const twin = earlier.find((other) => other.equipmentIds.some((id) => ids.includes(id)) && !sameLine(booking.lineId, other.lineId));
      const rival = twin === undefined ? await client.work_order.findFirst({
        where: { ...overlap, AND: [otherEquipmentLineWhere(booking.lineId)], OR: [{ planned_equipment_id: { in: ids } }, { work_order_resource_assignment: { some: { resource_type_code: 'EQUIPMENT', equipment_id: { in: ids } } } }] },
        select: { work_order_no: true }, orderBy: { work_order_id: 'asc' },
      }) : { work_order_no: twin.workOrderNo };
      if (rival !== null) blockers.push({ planId: booking.planId, code: EQUIPMENT_DOUBLE_BOOKED, message: equipmentMessage(rival.work_order_no) });
    }
    if (booking.moldIds.length > 0) {
      const ids = booking.moldIds;
      const twin = earlier.find((other) => other.moldIds.some((id) => ids.includes(id)) && otherLine(booking.lineId, other.lineId));
      const rival = twin === undefined ? await client.work_order.findFirst({
        where: { AND: [overlap, moldWhere(ids), otherLineWhere(booking.lineId)] },
        select: { work_order_no: true }, orderBy: { work_order_id: 'asc' },
      }) : { work_order_no: twin.workOrderNo };
      if (rival !== null) blockers.push({ planId: booking.planId, code: MOLD_DOUBLE_BOOKED, message: moldMessage(rival.work_order_no) });
    }
  }
  return blockers;
}

/** `otherLineWhere` 와 같은 판정 — 라인이 빈 W/O 는 라인이 있는 상대와 다른 라인이고, 둘 다 비면 막지 않는다. */
function otherLine(lineId: bigint | null, otherLineId: bigint | null): boolean {
  return lineId === null ? otherLineId !== null : otherLineId === null || otherLineId !== lineId;
}
