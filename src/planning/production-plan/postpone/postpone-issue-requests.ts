import { Prisma } from '@prisma/client';

import { weeklyWorkingDays } from '../../../app/policy/working-days';
import { toDateString } from '../../../common/master';
import { issueWorkDate } from '../../../core/calendar/issue-work-date';
import { DocumentStateService } from '../../../core/document-state';
import { lockOpenPickings } from '../../../core/material-issue/picking-lock';
import { closePickings, recordRequestAudit, requestProgress, requestTransition } from '../../../core/material-issue/request-lifecycle';
import { localDate } from '../plan-window';
import type { PostponeMove } from './postpone-planner';

/** 피킹·출고 전이면 작업일을 다시 정할 수 있는 요청 상태 — 대기·배포. */
const MOVABLE = ['WAITING', 'REGISTERED'];

/**
 * 밀린 W/O 의 출고 요청 작업일을 새 생산일(W/O 계획 시작의 공장 현지 날짜)의 직전 근무일로 다시 정한다 — 배포 때와 같은 계산이다.
 * 배포된 요청은 새 작업일이 오늘보다 뒤면 피킹 지시를 닫고 대기로 되돌린다(그날 0시 배포가 다시 낸다) — 요청 화면의 작업일 미루기와 같다.
 * 피킹·출고가 시작된 요청과 이관 예정은 그대로 둔다 — 나간 자재는 그 W/O 몫으로 남는다.
 */
export async function rescheduleIssueRequests(
  tx: Prisma.TransactionClient,
  documentState: DocumentStateService,
  moves: readonly PostponeMove[],
  actorId: number | undefined,
): Promise<void> {
  const works = moves.flatMap((move) => move.workOrders.map((work) => ({ move, work })))
    .filter(({ work }) => work.newStart !== null);
  if (works.length === 0) return;
  const [head] = moves;
  const plantId = head.plan.production_order.plant_id;
  const timezone = head.plan.production_order.plant.timezone_code;
  const today = localDate(new Date(), timezone);
  const days = await weeklyWorkingDays(tx, plantId, today);
  const workDateOf = new Map(works.map(({ work }) => [work.row.work_order_id, issueWorkDate(localDate(work.newStart as Date, timezone), days)]));

  const ids = [...workDateOf.keys()];
  const open = await tx.material_issue_request.findMany({ where: { work_order_id: { in: ids }, status_code: 'REGISTERED' }, select: { material_issue_request_id: true } });
  await lockOpenPickings(tx, open.map((row) => row.material_issue_request_id));
  await tx.$queryRaw`SELECT 1 FROM logistics.material_issue_request WHERE work_order_id = ANY(${ids}::bigint[]) ORDER BY material_issue_request_id FOR UPDATE`;
  const requests = await tx.material_issue_request.findMany({
    where: { work_order_id: { in: ids }, status_code: { in: MOVABLE } },
    select: { material_issue_request_id: true, work_order_id: true, status_code: true, issue_work_date: true },
    orderBy: { material_issue_request_id: 'asc' },
  });
  const actor = actorId ?? null;
  for (const request of requests) {
    const requestId = request.material_issue_request_id;
    if ((await requestProgress(tx, requestId)).started) continue;
    const before = toDateString(request.issue_work_date);
    const after = workDateOf.get(request.work_order_id as bigint) as string;
    const backToWaiting = request.status_code === 'REGISTERED' && after > today;
    if (before === after && !backToWaiting) continue;
    if (backToWaiting) await closePickings(tx, documentState, requestId, actor);
    await tx.material_issue_request.update({
      where: { material_issue_request_id: requestId },
      data: {
        issue_work_date: new Date(`${after}T00:00:00.000Z`),
        ...(backToWaiting ? { status_code: requestTransition(documentState, 'material-issue-request-postpone', request.status_code), released_at: null } : {}),
        updated_at: new Date(), updated_by: actor, version_no: { increment: 1 },
      },
    });
    if (before !== after) await recordRequestAudit(tx, { requestId, action: 'ISSUE_DATE_CHANGED', actorId: actor, detail: { before, after } });
    if (backToWaiting) await recordRequestAudit(tx, { requestId, action: 'REVERTED_TO_WAITING', actorId: actor });
  }
}
