import { Prisma } from '@prisma/client';

import { MES_MANAGED_OPERATION } from '../../core/work-order';
import { FINISHED_WORK_ORDER_STATUSES } from '../../production/work-order/work-order-progress';
import { PLAN_CANCELLED_SQL, plannedSupply, readPlanSupply } from '../production-plan/plan-quantity';
import { addDays, shiftWindow, timeOfColumn, zonedToUtc } from '../production-plan/plan-window';
import { compareSequence } from '../production-plan/plan-slot';
import { bottleneckOf } from '../production-plan/production-plan-view';
import { pairKey, readDefaultMapsOf } from '../production-plan/resource-assign';
import { standardCycleTimeSeconds } from '../production-plan/standard-cycle-time';
import { changeoverOf, lastPlansBefore, lineMaps, moldItems } from '../working-day/line-changeover';
import { Previous, SchedulePlan } from './schedule';

/**
 * `from`~`to` 는 물은 기간, `countFrom`~`countTo` 는 라인을 쓴다고 세는 기간이다. 세는 기간은 오늘을 품어 물은 기간이 달라도 같은 계획의
 * 예상 시각이 같다. 지금 작업 중이거나 멈춘 지 얼마 안 된 계획은 그 앞날이어도 센다.
 */
export interface ScheduleRange {
  from: string;
  to: string;
  countFrom: string;
  countTo: string;
}

/** 교대가 끝나거나 작업을 멈춘 지 이만큼 지난 계획은 언제 만들지 모른다(`stale`) — 주말을 넘긴 계획까지는 센다. */
export const STALE_DAYS = 3;
const STALE_MS = STALE_DAYS * 24 * 60 * 60 * 1000;

interface PlanRow {
  production_plan_id: bigint;
  plan_no: string;
  plan_date: string;
  planned_line_id: bigint;
  planned_shift_id: bigint;
  line_sequence_no: number | null;
  setup_minutes: number | null;
  planned_qty: Prisma.Decimal;
  bom_id: bigint;
  routing_id: bigint;
  item_id: bigint;
  shift_start: Date;
  shift_end: Date;
  works_finished: boolean | null;
  completed_at: Date | null;
  started_at: Date | null;
  ended_at: Date | null;
  running: boolean | null;
}

export interface LinePlan extends SchedulePlan {
  row: PlanRow;
  producedQty: number;
  remainingQty: number;
  /** 물은 기간의 계획인가 — 아니면 라인을 쓰는 것만 세고 응답에는 싣지 않는다. */
  asked: boolean;
}

export interface ScheduledLine {
  lineId: bigint;
  stopPct: number;
  /** 만드는 차례대로 — 물은 기간 밖의 계획도 있다(`asked`). */
  plans: LinePlan[];
  /** 세는 기간 직전의 마지막 계획이 라인에 남긴 품목·금형. */
  previous: Previous | null;
  processTypes: string[];
}

/** 라인·교대가 있는 살아 있는 계획과 그 작업 기록 — 살아 있는 계획은 순서 매기기(`plan-slot.ts`)와 같다. 재작업 W/O 는 계획의 진행이 아니다. */
async function readPlans(client: Prisma.TransactionClient, plantId: bigint, lineId: bigint | null, range: ScheduleRange, now: Date): Promise<PlanRow[]> {
  const works = Prisma.sql`production.work_order w WHERE w.production_plan_id = p.production_plan_id AND w.status_code <> 'CANCELLED' AND w.work_order_type_code <> 'REWORK'`;
  return client.$queryRaw<PlanRow[]>`
    SELECT p.production_plan_id, p.plan_no, p.plan_date::text AS plan_date, p.planned_line_id, p.planned_shift_id, p.line_sequence_no, p.setup_minutes,
           p.planned_qty, p.bom_id, p.routing_id, o.item_id, s.start_time AS shift_start, s.end_time AS shift_end,
           wo.works_finished, wo.completed_at, ws.started_at, ws.ended_at, ws.running
      FROM planning.production_plan p
      JOIN planning.production_order o ON o.production_order_id = p.production_order_id
      JOIN mdm.shift s ON s.shift_id = p.planned_shift_id
     CROSS JOIN LATERAL (SELECT bool_and(w.status_code = ANY(${FINISHED_WORK_ORDER_STATUSES})) AS works_finished, max(COALESCE(w.completed_at, w.closed_at)) AS completed_at FROM ${works}) wo
     CROSS JOIN LATERAL (SELECT min(t.started_at) AS started_at, max(t.ended_at) AS ended_at, bool_or(t.ended_at IS NULL) AS running
                           FROM production.work_session t WHERE t.work_order_id IN (SELECT w.work_order_id FROM ${works})) ws
     WHERE o.plant_id = ${plantId} AND p.planned_line_id IS NOT NULL ${lineId === null ? Prisma.empty : Prisma.sql`AND p.planned_line_id = ${lineId}`}
       AND p.plan_date <= ${range.countTo}::date
       AND (p.plan_date >= ${range.countFrom}::date
         OR p.production_plan_id IN (SELECT w.production_plan_id FROM production.work_session t JOIN production.work_order w ON w.work_order_id = t.work_order_id WHERE t.ended_at IS NULL)
         OR (p.plan_date >= ${range.countFrom}::date - 31
             AND EXISTS (SELECT 1 FROM production.work_order w JOIN production.work_session t ON t.work_order_id = w.work_order_id
                          WHERE w.production_plan_id = p.production_plan_id AND t.ended_at >= ${new Date(now.getTime() - STALE_MS)})))
       AND o.status_code <> 'CANCELLED'
       AND NOT (p.status_code = 'CONFIRMED' AND ${PLAN_CANCELLED_SQL})`;
}

/** 라인마다 계획과 예상 시각 계산에 쓸 값 — 물은 기간에 계획이 있는 라인만. */
export async function readLines(
  client: Prisma.TransactionClient,
  plant: { plantId: bigint; timezone: string },
  lineId: bigint | null,
  range: ScheduleRange,
  now: Date,
): Promise<ScheduledLine[]> {
  const rows = await readPlans(client, plant.plantId, lineId, range, now);
  const asked = (row: PlanRow): boolean => row.plan_date >= range.from && row.plan_date <= range.to;
  const lineIds = [...new Set(rows.filter(asked).map((row) => row.planned_line_id))];
  if (lineIds.length === 0) return [];
  const previousPlans = await lastPlansBefore(client, lineIds.map((id) => ({ lineId: id, from: range.countFrom })));
  const itemsOf = (id: bigint, index: number): bigint[] => [
    ...rows.filter((row) => row.planned_line_id === id).map((row) => row.item_id), ...(previousPlans[index] === null ? [] : [previousPlans[index].itemId]),
  ];
  const pairs = lineIds.map((id, index) => ({ plantId: plant.plantId, lineId: id, itemIds: [...new Set(itemsOf(id, index))] }));
  const [supply, operations, defaultMaps, mapOf, moldKeys, lines] = await Promise.all([
    readPlanSupply(client, rows.map((row) => row.production_plan_id)),
    client.routing_operation.findMany({
      where: { routing_id: { in: [...new Set(rows.map((row) => row.routing_id))] }, ...MES_MANAGED_OPERATION },
      // 품목 공통 금형은 금형이 필요한 첫 공정에 붙는다(`assignResources`) — 공정 순서가 흔들리면 병목이 바뀐다.
      orderBy: [{ routing_id: 'asc' }, { operation_seq: 'asc' }],
      select: {
        routing_id: true, routing_operation_id: true, process_id: true, equipment_required: true, mold_required: true, standard_cycle_time_sec: true,
        process: { select: { process_type_code: true } },
      },
    }),
    readDefaultMapsOf(client, rows.map((row) => ({ plantId: plant.plantId, itemId: row.item_id }))),
    lineMaps(client, pairs),
    moldItems(client, pairs),
    client.production_line.findMany({ where: { production_line_id: { in: lineIds } }, select: { production_line_id: true, expected_stop_pct: true } }),
  ]);
  const stopPctOf = new Map(lines.map((line) => [line.production_line_id, line.expected_stop_pct?.toNumber() ?? 0]));
  const changeover = (id: bigint, itemId: bigint) => changeoverOf(itemId, mapOf(id, itemId), moldKeys.has(pairKey(plant.plantId, itemId)));

  const planOf = (row: PlanRow): LinePlan => {
    const { producedQty, openQty } = supply.get(row.production_plan_id) ?? plannedSupply(row.planned_qty);
    const bottleneck = bottleneckOf(operations.filter((operation) => operation.routing_id === row.routing_id), defaultMaps.get(pairKey(plant.plantId, row.item_id)) ?? []);
    const cycleTimeSec = standardCycleTimeSeconds(bottleneck?.cycleTime);
    const workMs = (quantity: Prisma.Decimal): number | null => (bottleneck === null || cycleTimeSec === null
      ? null
      : quantity.mul(cycleTimeSec).mul(100_000).div(new Prisma.Decimal(100).minus(stopPctOf.get(row.planned_line_id) ?? 0).mul(bottleneck.cycleQty)).ceil().toNumber());
    const window = shiftWindow(row.plan_date, { startTime: timeOfColumn(row.shift_start), endTime: timeOfColumn(row.shift_end) }, plant.timezone);
    const { moldId, moldChangeSeconds, purgeSeconds } = changeover(row.planned_line_id, row.item_id);
    const started = row.started_at !== null || producedQty.gt(0);
    // 다 만들고 작업도 끝냈으면 W/O 마감을 기다리지 않는다 — 기다리면 마감할 때까지 끝이 계속 「지금」이 된다.
    const finished = row.works_finished === true || (started && openQty.lte(0) && row.running !== true);
    const touchedAt = Math.max(window.plannedEndAt.getTime(), row.ended_at?.getTime() ?? 0);
    return {
      row, itemId: row.item_id, moldId, moldChangeSeconds, purgeSeconds, setupMinutes: row.setup_minutes,
      windowStart: window.plannedStartAt.getTime(), windowEnd: window.plannedEndAt.getTime(),
      fullMs: workMs(row.planned_qty), remainingMs: workMs(openQty), producedQty: producedQty.toNumber(), remainingQty: openQty.toNumber(),
      started, startedAt: row.started_at?.getTime() ?? null,
      running: row.running === true,
      finished,
      stale: !finished && row.running !== true && touchedAt < now.getTime() - STALE_MS,
      asked: asked(row),
      endedAt: (row.ended_at ?? row.completed_at)?.getTime() ?? null,
    };
  };
  return lineIds.map((id, index) => {
    const own = rows.filter((row) => row.planned_line_id === id);
    const plans = own.map(planOf).sort((a, b) => a.windowStart - b.windowStart || compareSequence(a.row, b.row));
    const last = previousPlans[index];
    const routings = new Set(own.map((row) => row.routing_id));
    return {
      lineId: id,
      stopPct: stopPctOf.get(id) ?? 0,
      plans,
      previous: last === null ? null : {
        itemId: last.itemId, moldId: changeover(id, last.itemId).moldId,
        busyUntil: (last.shift === null ? zonedToUtc(addDays(last.planDate, 1), '00:00:00', plant.timezone) : shiftWindow(last.planDate, last.shift, plant.timezone).plannedEndAt).getTime(),
      },
      processTypes: [...new Set(operations.filter((operation) => routings.has(operation.routing_id)).map((operation) => operation.process.process_type_code))].sort(),
    };
  });
}
