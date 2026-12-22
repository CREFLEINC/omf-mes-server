import { Prisma } from '@prisma/client';

import { PrismaService } from '../../prisma/prisma.service';
import { AutoFinalizeReasonCode } from './auto-finalize-attempt';
import { AutoFinalizeStateCode, AutoFinalizeView, autoFinalizeViews } from './auto-finalize-status';
import { unsettledCancelled } from './cancelled-settlement';
import { FinalCloseFacts, loadFinalCloseFacts } from './final-close-load';
import { mapLimit } from './map-limit';

const STATES: readonly AutoFinalizeStateCode[] = ['OFF', 'BLOCKED', 'ERROR', 'SCHEDULED', 'NEXT_RUN'];
const REASONS: readonly AutoFinalizeReasonCode[] = [
  'ISSUE_CANCEL_PENDING', 'CONSUMPTION_SURPLUS', 'CONSUMPTION_SHORTAGE', 'UOM_UNCONVERTIBLE',
  'INPUT_UNCONFIRMED', 'RETURN_NOT_RECEIVED', 'WIP_INPUT_SHORTAGE', 'OPEN_SESSION',
];

export interface AutoFinalizeQuery {
  autoFinalizeStateCode?: AutoFinalizeStateCode;
  autoFinalizeReasonCode?: AutoFinalizeReasonCode;
  withAutoFinalizeSummary?: boolean;
}

/** 계약 `WorkOrderAutoFinalizeSummary` — 상태·이유마다 모든 코드를 정해진 순서로 낸다(0 포함). 이유가 둘인 W/O 는 양쪽에 센다. */
export interface AutoFinalizeSummary {
  waitingCount: number;
  stateCounts: { stateCode: AutoFinalizeStateCode; count: number }[];
  reasonCounts: { reasonCode: AutoFinalizeReasonCode; count: number }[];
}

export function autoFinalizeSummaryOf(views: readonly AutoFinalizeView[]): AutoFinalizeSummary {
  return {
    waitingCount: views.length,
    stateCounts: STATES.map((stateCode) => ({ stateCode, count: views.filter((view) => view.stateCode === stateCode).length })),
    reasonCounts: REASONS.map((reasonCode) => ({
      reasonCode, count: views.filter((view) => view.reasons.some((reason) => reason.reasonCode === reasonCode)).length,
    })),
  };
}

export function matchesAutoFinalize(view: AutoFinalizeView, query: AutoFinalizeQuery): boolean {
  return (query.autoFinalizeStateCode === undefined || view.stateCode === query.autoFinalizeStateCode)
    && (query.autoFinalizeReasonCode === undefined || view.reasons.some((reason) => reason.reasonCode === query.autoFinalizeReasonCode));
}

/**
 * 자동 최종 마감 거르기·합계(사용자 결정 2026-12-22) — 계산값이라 다른 조건으로 좁힌 최종 마감 대기 W/O 를 모두 대조해 상태를 센다.
 * 합계는 자기 거르기(상태·이유) «앞»의 범위다 — 화면이 이유를 바꿔 골라도 합계가 그대로다. 센 사실은 목록 행이 다시 쓰도록 돌려준다.
 * 거르기·합계를 안 받으면 아무것도 세지 않는다.
 */
export async function autoFinalizeScope(
  prisma: PrismaService, base: Prisma.work_orderWhereInput, query: AutoFinalizeQuery, now: Date, concurrency: number,
): Promise<{ where: Prisma.work_orderWhereInput; summary?: AutoFinalizeSummary; facts: Map<bigint, FinalCloseFacts> }> {
  const filtering = query.autoFinalizeStateCode !== undefined || query.autoFinalizeReasonCode !== undefined;
  if (!filtering && query.withAutoFinalizeSummary !== true) return { where: base, facts: new Map() };
  const candidates = await prisma.work_order.findMany({
    where: { AND: [base, { work_order_final_close: { is: null },
      OR: [{ status_code: 'CLOSED' }, { work_order_id: { in: await unsettledCancelled(prisma) } }] }] },
    select: { work_order_id: true }, orderBy: { work_order_id: 'asc' },
  });
  const facts = await mapLimit(candidates, concurrency, ({ work_order_id: id }) => loadFinalCloseFacts(prisma, id));
  const views = await autoFinalizeViews(prisma, facts, now);
  const matched = facts.map((fact) => fact.workOrderId).filter((id) => matchesAutoFinalize(views.get(id) as AutoFinalizeView, query));
  return {
    where: filtering ? { AND: [base, { work_order_id: { in: matched } }] } : base,
    ...(query.withAutoFinalizeSummary === true ? { summary: autoFinalizeSummaryOf([...views.values()]) } : {}),
    facts: new Map(facts.map((fact) => [fact.workOrderId, fact])),
  };
}
