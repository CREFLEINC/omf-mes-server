import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { PrismaService } from '../../prisma/prisma.service';
import { LinePlan } from '../line-schedule/line-schedule-reader';
import { LineScheduleQuery, SchedulePlant, countRange, loadSchedule, scheduleScope, spanRange } from '../line-schedule/line-schedule.service';
import { ScheduledPlan, Span } from '../line-schedule/schedule';
import { addDays, localDate } from '../production-plan/plan-window';
import {
  PartDemand, PartShare, PartSupply, earliestStart, latestNewStarts, latestSupplyStart, lotsOf, neededAt, sharePart, startBefore,
} from './part-flow';
import { PartFacts, PartNeed, readParts } from './part-reader';

/** 물은 기간 뒤로 이만큼까지의 사출 계획도 부품을 만드는 것으로 센다 — 늦게라도 만들 계획이 있으면 「모자람」 이 아니라 「늦음」 이다. */
const SUPPLY_DAYS = 7;
/** 물은 기간 밖의 계획도 모두 싣는다 — 응답에서만 거른다. */
const ANY_DAY = { from: '0001-01-01', to: '9999-12-31' };

export type PartRequirements = Awaited<ReturnType<PartRequirementService['read']>>;
type UnknownReason = 'LOT_SIZE_MISSING' | 'CYCLE_TIME_MISSING' | 'SCHEDULE_UNKNOWN';

interface Entry {
  lineId: bigint;
  plan: LinePlan;
  expected: ScheduledPlan;
  spans: readonly Span[];
  /** 남은 수량을 만들기 시작하는 시각 — 이미 시작한 계획은 지금부터 잇는 시각이다. 모르면 null. */
  resumeAt: number | null;
}

export interface PartPlan extends PartNeed {
  entry: Entry;
  share: PartShare;
  demand: PartDemand | null;
  earliestAt: number | null;
  unknownReasonCode: UnknownReason | null;
}

/** 조립 계획마다 사내 생산 부품이 얼마나 언제까지 필요한가 — 읽을 때마다 계산하고 저장하지 않는다(사용자 결정 2026-12-29). */
@Injectable()
export class PartRequirementService {
  constructor(private readonly prisma: PrismaService) {}

  async read(query: LineScheduleQuery, actorUserId: number, now: Date = new Date()) {
    const { plant, lineId } = await scheduleScope(this.prisma, query, actorUserId);
    const { planDateFrom: from, planDateTo: to } = query;
    const { entries, plans } = await loadPartPlans(this.prisma, plant, { from, to }, now);
    const asked = ({ lineId: id, plan }: Entry): boolean => plan.row.plan_date >= from && plan.row.plan_date <= to && (lineId === null || id === lineId);
    return {
      calculatedAt: now.toISOString(),
      items: entries.filter((entry) => plans.has(entry) && asked(entry)).map((entry) => itemView(entry, plans.get(entry) as PartPlan[], entries, plans, now.getTime())),
    };
  }
}

/** 라인마다의 예상 시각과, 조립 계획마다 재고와 사출 LOT 을 나눠 가진 결과. */
export async function loadPartPlans(client: Prisma.TransactionClient, plant: SchedulePlant, { from, to }: { from: string; to: string }, now: Date) {
  const count = countRange(from, to, localDate(now, plant.timezone));
  const range = { ...ANY_DAY, countFrom: count.countFrom, countTo: addDays(count.countTo, SUPPLY_DAYS) };
  const lines = (await loadSchedule(client, plant, null, range, now)).sort((a, b) => Number(a.line.lineId - b.line.lineId));
  const entries = lines
    .flatMap(({ line, spans, expected }) => line.plans.map((plan, index): Entry => ({
      lineId: line.lineId, plan, spans, expected: expected[index], resumeAt: resumeAtOf(plan, expected[index], spans),
    })))
    .filter(({ plan }) => !plan.finished && !plan.stale);
  const facts = await readParts(client, plant, entries.map(({ plan }) => plan), spanRange(range), now);
  return { range, lines, entries, plans: planParts(entries, facts, now.getTime()) };
}

function resumeAtOf(plan: LinePlan, expected: ScheduledPlan, spans: readonly Span[]): number | null {
  if (!plan.started) return expected.startAt;
  return expected.endAt === null || plan.remainingMs === null ? null : startBefore(spans, expected.endAt, plan.remainingMs);
}

/** 부품마다 먼저 시작하는 조립부터 재고와 LOT 을 나눠 갖는다. */
function planParts(entries: readonly Entry[], { parts, needs, releasedLotSize }: PartFacts, now: number): Map<Entry, PartPlan[]> {
  const result = new Map<Entry, PartPlan[]>(entries.filter(({ plan }) => needs.has(plan)).map((entry) => [entry, []]));
  const users = [...result.keys()].sort((a, b) => (a.resumeAt ?? Infinity) - (b.resumeAt ?? Infinity) || 0);
  for (const part of parts.values()) {
    const rows = users.flatMap((entry) => (needs.get(entry.plan) as PartNeed[]).filter((need) => need.part === part).map((need) => ({ entry, need })));
    const lots = entries.filter(({ plan }) => plan.itemId === part.itemId).flatMap(({ plan, expected, spans }) => lotsOf({
      planId: plan.row.production_plan_id, remainingQty: plan.remainingQty, remainingMs: plan.remainingMs, endAt: expected.endAt, spans,
      producedQty: plan.producedQty, lotSize: releasedLotSize.get(plan.row.production_plan_id) ?? part.lotSize,
    }));
    const shares = sharePart(rows.map(({ need }) => need), part.stockQty, lots);
    rows.forEach(({ entry, need }, index) => {
      const share = shares[index];
      const { resumeAt, plan, spans } = entry;
      const demand = resumeAt === null || plan.remainingMs === null || need.requiredQty <= 0
        ? null : { startAt: resumeAt, requiredQty: need.requiredQty, heldQty: need.heldQty, msPerPart: plan.remainingMs / need.requiredQty, spans };
      const unknownReasonCode = unknownReason(entry, need, share);
      result.get(entry)?.push({ ...need, entry, share, demand, unknownReasonCode, earliestAt: demand === null || unknownReasonCode !== null ? null : earliestStart(demand, share, now) });
    });
  }
  return result;
}

function unknownReason({ plan, resumeAt }: Entry, { part }: PartNeed, share: PartShare): UnknownReason | null {
  if (plan.remainingMs === null) return 'CYCLE_TIME_MISSING';
  if (resumeAt === null) return 'SCHEDULE_UNKNOWN';
  const blind = share.takes.find(({ lot }) => lot.at === null)?.lot.supply;
  if (blind !== undefined) return blind.lotSize === null ? 'LOT_SIZE_MISSING' : blind.remainingMs === null ? 'CYCLE_TIME_MISSING' : 'SCHEDULE_UNKNOWN';
  if (share.shortageQty <= 0) return null;
  return part.lotSize === null ? 'LOT_SIZE_MISSING' : part.make === null ? 'CYCLE_TIME_MISSING' : null;
}

/** 부품이 모두 끊기지 않는 가장 이른 시작 — 하나라도 모르거나 모자라면 null. 사내 생산 부품이 없으면 언제든 된다. */
function earliestOf(parts: readonly PartPlan[], now: number): number | null {
  const starts = parts.map((part) => part.earliestAt);
  return starts.includes(null) ? null : Math.max(now, ...(starts as number[]));
}

const at = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

function itemView(entry: Entry, parts: readonly PartPlan[], entries: readonly Entry[], plans: ReadonlyMap<Entry, PartPlan[]>, now: number) {
  const { plan, expected, resumeAt, lineId } = entry;
  const earliestAt = earliestOf(parts, now);
  const waitMinutes = earliestAt === null || resumeAt === null ? 0 : Math.max(0, Math.ceil((earliestAt - resumeAt) / 60_000));
  const statusCode = parts.some((part) => part.share.shortageQty > 0) ? 'SHORT' as const : earliestAt === null ? 'UNKNOWN' as const : waitMinutes > 0 ? 'LATE' as const : 'READY' as const;
  const swaps = plan.started || resumeAt === null ? [] : entries.slice(entries.indexOf(entry) + 1).filter((other) => {
    const start = other.lineId !== lineId || other.plan.started ? null : earliestOf(plans.get(other) ?? [], now);
    return start !== null && start <= resumeAt;
  });
  return {
    productionPlanId: Number(plan.row.production_plan_id),
    planNo: plan.row.plan_no,
    productionLineId: Number(lineId),
    itemId: Number(plan.itemId),
    remainingQty: plan.remainingQty,
    expectedStartAt: at(expected.startAt),
    expectedEndAt: at(expected.endAt),
    statusCode,
    earliestStartAt: at(earliestAt),
    waitMinutes,
    swapPlanIds: swaps.map((other) => Number(other.plan.row.production_plan_id)),
    parts: parts.map((part) => partView(part, entries)),
  };
}

function partView({ part, share, demand, requiredQty, earliestAt, unknownReasonCode }: PartPlan, entries: readonly Entry[]) {
  const enough = share.takes.length === 0 && share.shortageQty <= 0;
  return {
    itemId: Number(part.itemId),
    itemCode: part.itemCode,
    itemName: part.itemName,
    uomCode: part.uomCode,
    lotSize: part.lotSize,
    requiredQty,
    stockQty: share.stockQty,
    shortageQty: share.shortageQty,
    neededAt: demand === null || enough ? null : at(neededAt(demand, share.stockQty)),
    earliestStartAt: at(earliestAt),
    latestStarts: demand === null || part.lotSize === null || part.make === null ? []
      : latestNewStarts(demand, share, { ...part.make, lotSize: part.lotSize }).map(({ lineCount, startAt }) => ({ lineCount, startAt: at(startAt) as string })),
    unknownReasonCode,
    supplies: [...new Set(share.takes.map(({ lot }) => lot.supply))].map((supply) => supplyView(supply, share, demand, entries)),
  };
}

function supplyView(supply: PartSupply, share: PartShare, demand: PartDemand | null, entries: readonly Entry[]) {
  const { plan, lineId } = entries.find((entry) => entry.plan.row.production_plan_id === supply.planId) as Entry;
  const takes = share.takes.filter(({ lot }) => lot.supply === supply);
  return {
    productionPlanId: Number(supply.planId),
    planNo: plan.row.plan_no,
    productionLineId: Number(lineId),
    qty: takes.reduce((sum, take) => sum + take.qty, 0),
    firstLotAt: at(takes[0].lot.at),
    expectedEndAt: at(supply.endAt),
    latestStartAt: plan.started || demand === null ? null : at(latestSupplyStart(demand, share, supply)),
  };
}
