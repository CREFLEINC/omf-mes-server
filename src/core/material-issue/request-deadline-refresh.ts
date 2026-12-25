import { Prisma } from '@prisma/client';

import { earliestDeadline, workOrderDeadlines } from './arrival-deadline';
import { lockOpenPickings } from './picking-lock';
import { requestProgress } from './request-lifecycle';

/** 끝난 W/O 는 묶음 요청의 기한에 넣지 않는다. */
const ENDED = ['CLOSED', 'CANCELLED'];

/**
 * W/O 계획 시작이 바뀐 뒤 그 W/O 자재를 부른 보충 요청의 도착 기한과 긴급을 다시 정한다(사용자 결정 2026-12-26) — 만들 때와 같은 규칙이고,
 * 「요청한 시각」은 요청을 만든 때다. 집기 시작한 요청과 끝난 요청은 그대로 둔다. 요청 수량과 피킹 지시는 바꾸지 않는다.
 */
export async function refreshRequestDeadlines(tx: Prisma.TransactionClient, workOrderIds: readonly bigint[], actorId: number | null): Promise<void> {
  if (workOrderIds.length === 0) return;
  const where: Prisma.material_issue_requestWhereInput = {
    status_code: { in: ['WAITING', 'REGISTERED'] },
    closed_at: null,
    OR: [
      { demand_work_order_id: { in: [...workOrderIds] } },
      { material_issue_request_line: { some: { demand: { some: { work_order_id: { in: [...workOrderIds] } } } } } },
    ],
  };
  const ids = (await tx.material_issue_request.findMany({ where, select: { material_issue_request_id: true } })).map((row) => row.material_issue_request_id);
  if (ids.length === 0) return;
  await lockOpenPickings(tx, ids);
  await tx.$queryRaw`SELECT 1 FROM logistics.material_issue_request WHERE material_issue_request_id = ANY(${ids}::bigint[]) ORDER BY material_issue_request_id FOR UPDATE`;
  const requests = await tx.material_issue_request.findMany({
    where: { AND: [where, { material_issue_request_id: { in: ids } }] },
    select: {
      material_issue_request_id: true, demand_work_order_id: true, created_at: true, required_at: true, is_urgent: true,
      location: { select: { warehouse: { select: { plant_id: true } } } },
      material_issue_request_line: { select: { demand: { select: { work_order_id: true } } } },
    },
    orderBy: { material_issue_request_id: 'asc' },
  });
  for (const request of requests) {
    const plantId = request.location?.warehouse.plant_id;
    if (plantId === undefined || (await requestProgress(tx, request.material_issue_request_id)).started) continue;
    const asked = request.demand_work_order_id === null
      ? request.material_issue_request_line.flatMap((line) => line.demand.map((demand) => demand.work_order_id))
      : [request.demand_work_order_id];
    const open = await tx.work_order.findMany({ where: { work_order_id: { in: asked }, status_code: { notIn: ENDED } }, select: { work_order_id: true } });
    const deadlines = await workOrderDeadlines(tx, plantId, open.map((row) => row.work_order_id), request.created_at);
    const next = earliestDeadline([...deadlines.values()]);
    if (next === null || (next.urgent === request.is_urgent && next.requiredAt.getTime() === request.required_at?.getTime())) continue;
    await tx.material_issue_request.update({
      where: { material_issue_request_id: request.material_issue_request_id },
      data: { required_at: next.requiredAt, is_urgent: next.urgent, updated_at: new Date(), updated_by: actorId, version_no: { increment: 1 } },
    });
  }
}
