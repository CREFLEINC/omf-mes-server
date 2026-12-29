import { Prisma } from '@prisma/client';

import { MES_MANAGED_OPERATION } from '../../core/work-order';
import { ScheduleRange } from '../line-schedule/line-schedule-reader';
import { SchedulePlant, lineSpans, loadSchedule, spanRange } from '../line-schedule/line-schedule.service';
import { Previous } from '../line-schedule/schedule';
import { CONFIRMED_PLAN_QTY_SQL, DRAFT_PLAN_QTY_SQL } from '../production-plan/plan-quantity';
import { addDays, shiftWindow, zonedToUtc } from '../production-plan/plan-window';
import { pairKey } from '../production-plan/resource-assign';
import { changeoverOf, lastPlansBefore, lineMaps, moldItems } from '../working-day/line-changeover';
import { FreeLine, gapsOf } from './part-distribute';
import { Part } from './part-reader';

export type ShiftAt = (at: number) => { planDate: string; shiftId: bigint; startAt: number };
type Scheduled = Awaited<ReturnType<typeof loadSchedule>>;

/**
 * 부품을 만들 수 있는 라인 — 품목-생산라인 연결, 없으면 품목-설비 연결의 설비가 있는 라인, 그것도 없으면 부품 Routing 공정의 설비가 있는 라인.
 * 사용 중인 맨 아래 라인만이고, 앞에 있을수록 먼저 고른다.
 */
async function capableLines(client: Prisma.TransactionClient, plantId: bigint, part: Pick<Part, 'itemId' | 'routingId'>) {
  const linked = await client.item_production_line.findMany({
    where: { plant_id: plantId, item_id: part.itemId, is_active: true },
    orderBy: [{ is_default: 'desc' }, { priority_no: 'asc' }, { production_line_id: 'asc' }],
    select: { production_line_id: true },
  });
  const ids = linked.map((row) => row.production_line_id);
  if (ids.length === 0) {
    const maps = await client.item_resource_map.findMany({
      where: { plant_id: plantId, item_id: part.itemId, is_active: true, equipment: { is_active: true, production_line_id: { not: null } } },
      orderBy: [{ is_default: 'desc' }, { priority_no: 'asc' }, { item_resource_map_id: 'asc' }],
      select: { equipment: { select: { production_line_id: true } } },
    });
    ids.push(...maps.flatMap((row) => row.equipment?.production_line_id ?? []));
  }
  if (ids.length === 0) {
    const equipment = await client.equipment.findMany({
      where: { is_active: true, production_line_id: { not: null }, process: { routing_operation: { some: { routing_id: part.routingId, ...MES_MANAGED_OPERATION } } } },
      orderBy: { production_line_id: 'asc' },
      select: { production_line_id: true },
    });
    ids.push(...equipment.flatMap((row) => row.production_line_id ?? []));
  }
  const [rows, parents] = await Promise.all([
    client.production_line.findMany({ where: { production_line_id: { in: ids }, plant_id: plantId, is_active: true }, select: { production_line_id: true, expected_stop_pct: true } }),
    client.production_line.findMany({ where: { parent_line_id: { in: ids }, is_active: true }, select: { parent_line_id: true } }),
  ]);
  const groups = new Set(parents.map((row) => row.parent_line_id));
  const lineOf = new Map(rows.map((row) => [row.production_line_id, row]));
  return [...new Set(ids)].flatMap((id) => (groups.has(id) ? [] : lineOf.get(id) ?? []));
}

/** 부품을 만들 수 있는 라인마다 속도와 빈 시간. */
export async function readFreeLines(
  client: Prisma.TransactionClient, plant: SchedulePlant, part: Pick<Part, 'itemId' | 'routingId' | 'processTypes'> & { msPerPart: number },
  scheduled: Scheduled, range: ScheduleRange, shiftAt: ShiftAt, now: Date,
): Promise<FreeLine[]> {
  const lines = await capableLines(client, plant.plantId, part);
  const scheduleOf = new Map(scheduled.map((row) => [row.line.lineId, row]));
  const idle = lines.filter((line) => !scheduleOf.has(line.production_line_id)).map((line) => ({ lineId: line.production_line_id, processTypes: part.processTypes, plans: [] }));
  const last = await lastPlansBefore(client, idle.map((line) => ({ lineId: line.lineId, from: range.countFrom })));
  const pairs = lines.map((line) => {
    const before = last[idle.findIndex((row) => row.lineId === line.production_line_id)];
    return { plantId: plant.plantId, lineId: line.production_line_id, itemIds: [part.itemId, ...(before == null ? [] : [before.itemId])] };
  });
  const [spansOf, mapOf, molds] = await Promise.all([lineSpans(client, plant, idle, spanRange(range)), lineMaps(client, pairs), moldItems(client, pairs)]);
  return lines.map((line) => {
    const lineId = line.production_line_id;
    const settingOf = (itemId: bigint) => changeoverOf(itemId, mapOf(lineId, itemId), molds.has(pairKey(plant.plantId, itemId)));
    const index = idle.findIndex((row) => row.lineId === lineId);
    const before = last[index];
    const previous: Previous | null = before == null ? null : {
      itemId: before.itemId, moldId: settingOf(before.itemId).moldId,
      busyUntil: (before.shift === null ? zonedToUtc(addDays(before.planDate, 1), '00:00:00', plant.timezone) : shiftWindow(before.planDate, before.shift, plant.timezone).plannedEndAt).getTime(),
    };
    const row = scheduleOf.get(lineId);
    const timeline = row === undefined ? { plans: [], expected: [], spans: spansOf(idle[index]), previous } : { ...row, plans: row.line.plans, previous: row.line.previous };
    const { moldId, moldChangeSeconds, purgeSeconds } = settingOf(part.itemId);
    return {
      lineId, spans: timeline.spans, msPerPart: (part.msPerPart * 100) / (100 - (line.expected_stop_pct?.toNumber() ?? 0)),
      gaps: gapsOf(timeline, { itemId: part.itemId, moldId, moldChangeSeconds, purgeSeconds }, (time) => shiftAt(time).startAt, now.getTime()),
    };
  });
}

export interface OpenOrder {
  productionOrderId: bigint;
  productionOrderNo: string;
  uomId: bigint;
  /** 아직 계획하지 않은 수량. */
  remainingQty: Prisma.Decimal;
}

/** 그 부품의 계획을 더 세울 수 있는 ERP W/O — 먼저 받은 것부터. 남은 수량은 계획 등록이 막는 기준(`assertWithinOrder`)과 같다. */
export async function readOpenOrders(client: Prisma.TransactionClient, plantId: bigint, itemId: bigint): Promise<OpenOrder[]> {
  const rows = await client.$queryRaw<{ production_order_id: bigint; production_order_no: string; uom_id: bigint; remaining: Prisma.Decimal }[]>`
    SELECT o.production_order_id, o.production_order_no, o.uom_id, o.order_qty - ${CONFIRMED_PLAN_QTY_SQL} - ${DRAFT_PLAN_QTY_SQL} AS remaining
      FROM planning.production_order o
     WHERE o.plant_id = ${plantId} AND o.item_id = ${itemId} AND o.status_code <> 'CANCELLED' AND o.linked_internal_order_id IS NULL
     ORDER BY o.production_order_id`;
  return rows.map((row) => ({ productionOrderId: row.production_order_id, productionOrderNo: row.production_order_no, uomId: row.uom_id, remainingQty: new Prisma.Decimal(row.remaining) }))
    .filter((order) => order.remainingQty.gt(0));
}
