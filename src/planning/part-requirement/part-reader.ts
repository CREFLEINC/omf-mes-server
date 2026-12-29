import { Prisma } from '@prisma/client';

import { BOM_COMPONENT_SELECT, loadStockUomTable, materialRequirements, stockUomLines } from '../../core/bom';
import { MES_MANAGED_OPERATION } from '../../core/work-order';
import { remainingQty } from '../../production/work-order/close-adjustment/close-adjustment-rules';
import { producedTotalsOf } from '../../production/work-order/final-close-load';
import { loadIssuedLotsMany } from '../../production/work-order/issued-lots';
import { plantStock } from '../bom/material-availability';
import { LinePlan } from '../line-schedule/line-schedule-reader';
import { SchedulePlant, lineSpans } from '../line-schedule/line-schedule.service';
import { chooseRouting, readMastersOf } from '../production-plan/master-choice';
import { localDate } from '../production-plan/plan-window';
import { bottleneckOf } from '../production-plan/production-plan-view';
import { pairKey, readDefaultMapsOf } from '../production-plan/resource-assign';
import { changeoverOf } from '../working-day/line-changeover';
import { NewSupply } from './part-flow';

const ZERO = new Prisma.Decimal(0);

/** 사내에서 만드는 부품. */
export interface Part {
  itemId: bigint;
  itemCode: string;
  itemName: string;
  uomCode: string;
  stockQty: number;
  /** 새로 만들 때의 LOT 크기 — 품목 기본값, 없으면 그 품목을 마지막으로 배포한 W/O 의 값. */
  lotSize: number | null;
  routingId: bigint;
  processTypes: string[];
  /** 새로 만들 때의 속도와 준비 시간 — 표준 C/T 가 없으면 null. */
  make: Omit<NewSupply, 'lotSize'> | null;
}

export interface PartNeed {
  part: Part;
  requiredQty: number;
  /** 그 계획의 W/O 로 이미 나갔고 아직 안 쓴 양. */
  heldQty: number;
}

export interface PartFacts {
  parts: Map<bigint, Part>;
  /** 계획마다 필요한 부품 — 부품이 없는 계획은 빠진다. */
  needs: Map<LinePlan, PartNeed[]>;
  /** 배포한 W/O 의 LOT 크기. */
  releasedLotSize: Map<bigint, number>;
}

/** 살아 있는 계획들이 쓰는 사내 생산 부품 — BOM 바로 아래 구성품 가운데 이 공장에서 만드는 Routing 이 있는 품목. */
export async function readParts(
  client: Prisma.TransactionClient, plant: SchedulePlant, plans: readonly LinePlan[], range: { from: string; to: string }, now: Date,
): Promise<PartFacts> {
  const components = await client.bom_component.findMany({
    where: { bom_id: { in: [...new Set(plans.map((plan) => plan.row.bom_id))] } },
    select: { ...BOM_COMPONENT_SELECT, bom_id: true, bom: { select: { base_qty: true } } },
    orderBy: { bom_component_id: 'asc' },
  });
  const routingOf = await ownRoutings(client, plant.plantId, [...new Set(components.map((row) => row.component_item_id))], now);
  const itemIds = [...routingOf.keys()];
  const own = components.filter((row) => routingOf.has(row.component_item_id));
  const boms = new Set(own.map((row) => row.bom_id));
  const works = await client.work_order.findMany({
    where: { production_plan_id: { in: plans.map((plan) => plan.row.production_plan_id) }, status_code: { not: 'CANCELLED' }, work_order_type_code: { not: 'REWORK' } },
    select: { work_order_id: true, production_plan_id: true, lot_size: true },
    orderBy: { work_order_id: 'asc' },
  });
  const planOf = new Map(plans.map((plan) => [plan.row.production_plan_id, plan]));
  const users = works.filter((work) => boms.has((planOf.get(work.production_plan_id as bigint) as LinePlan).row.bom_id)).map((work) => work.work_order_id);
  const [parts, table, issued, produced] = await Promise.all([
    readPartItems(client, plant, routingOf, range),
    loadStockUomTable(client, itemIds, localDate(now, plant.timezone)),
    loadIssuedLotsMany(client, users),
    producedTotalsOf(client, users),
  ]);

  const needs = new Map<LinePlan, PartNeed[]>();
  for (const plan of plans) {
    const rows = own.filter((row) => row.bom_id === plan.row.bom_id);
    if (rows.length === 0) continue;
    const mine = works.filter((work) => work.production_plan_id === plan.row.production_plan_id).map((work) => work.work_order_id);
    const requirement = (quantity: Prisma.Decimal): Map<bigint, Prisma.Decimal> => sumByItem(
      stockUomLines(table, materialRequirements(rows, quantity, rows[0].bom.base_qty)).map(({ line }) => ({ itemId: line.item_id, qty: line.requested_qty })),
    );
    const required = requirement(new Prisma.Decimal(plan.remainingQty));
    const used = requirement(mine.reduce((sum, id) => sum.plus(produced.get(id) ?? ZERO), ZERO));
    const left = sumByItem(mine.flatMap((id) => (issued.get(id)?.lots ?? []).map((lot) => ({ itemId: lot.itemId, qty: remainingQty(lot.tally) }))));
    needs.set(plan, [...required].map(([itemId, qty]) => ({
      part: parts.get(itemId) as Part,
      requiredQty: qty.toNumber(),
      heldQty: Prisma.Decimal.max((left.get(itemId) ?? ZERO).minus(used.get(itemId) ?? ZERO), ZERO).toNumber(),
    })));
  }
  return { parts, needs, releasedLotSize: new Map(works.flatMap((work) => (work.lot_size === null ? [] : [[work.production_plan_id as bigint, work.lot_size.toNumber()]]))) };
}

function sumByItem(rows: readonly { itemId: bigint; qty: Prisma.Decimal }[]): Map<bigint, Prisma.Decimal> {
  const sums = new Map<bigint, Prisma.Decimal>();
  for (const row of rows) sums.set(row.itemId, (sums.get(row.itemId) ?? ZERO).plus(row.qty));
  return sums;
}

/** 품목마다 이 공장의 공정으로 된 기본 Routing — 사 오는 품목은 빠진다. */
async function ownRoutings(client: Prisma.TransactionClient, plantId: bigint, itemIds: readonly bigint[], now: Date): Promise<Map<bigint, bigint>> {
  const { routings } = await readMastersOf(client, itemIds.map((itemId) => ({ plantId, itemId })), now);
  const chosen = itemIds.flatMap((itemId) => {
    const { routingId } = chooseRouting((routings.get(pairKey(plantId, itemId)) ?? []).map((row) => ({ routingId: row.routing_id, isDefault: row.is_default })));
    return routingId === null ? [] : [[itemId, routingId] as const];
  });
  const here = await client.routing_operation.findMany({
    where: { routing_id: { in: chosen.map(([, routingId]) => routingId) }, ...MES_MANAGED_OPERATION, process: { plant_id: plantId } },
    distinct: ['routing_id'],
    select: { routing_id: true },
  });
  const ids = new Set(here.map((row) => row.routing_id));
  return new Map(chosen.filter(([, routingId]) => ids.has(routingId)));
}

async function readPartItems(
  client: Prisma.TransactionClient, plant: SchedulePlant, routingOf: ReadonlyMap<bigint, bigint>, range: { from: string; to: string },
): Promise<Map<bigint, Part>> {
  const itemIds = [...routingOf.keys()];
  if (itemIds.length === 0) return new Map();
  const [items, operations, defaultMaps, setups, lastLotSizes, { available }] = await Promise.all([
    client.item.findMany({
      where: { item_id: { in: itemIds } },
      select: { item_id: true, item_code: true, item_name: true, default_production_lot_size: true, uom: { select: { uom_code: true } } },
    }),
    client.routing_operation.findMany({
      where: { routing_id: { in: [...routingOf.values()] }, ...MES_MANAGED_OPERATION },
      orderBy: [{ routing_id: 'asc' }, { operation_seq: 'asc' }],
      select: {
        routing_id: true, routing_operation_id: true, process_id: true, equipment_required: true, mold_required: true, standard_cycle_time_sec: true,
        process: { select: { process_type_code: true } },
      },
    }),
    readDefaultMapsOf(client, itemIds.map((itemId) => ({ plantId: plant.plantId, itemId }))),
    client.item_resource_map.findMany({
      where: { plant_id: plant.plantId, item_id: { in: itemIds }, is_active: true },
      orderBy: [{ is_default: 'desc' }, { priority_no: 'asc' }, { item_resource_map_id: 'asc' }],
      select: { item_id: true, mold_id: true, mold_change_minutes: true, purge_minutes: true },
    }),
    client.$queryRaw<{ item_id: bigint; lot_size: Prisma.Decimal }[]>`
      SELECT DISTINCT ON (item_id) item_id, lot_size FROM production.work_order
       WHERE item_id = ANY(${itemIds}::bigint[]) AND lot_size IS NOT NULL ORDER BY item_id, work_order_id DESC`,
    plantStock(client, plant.plantId, itemIds),
  ]);
  const lastLotSize = new Map(lastLotSizes.map((row) => [row.item_id, row.lot_size]));
  // 어느 라인에서 만들지 아직 모른다 — 공장 달력과 그 품목 공정의 교대로 센다.
  const shifts = items.map((item) => {
    const own = operations.filter((operation) => operation.routing_id === routingOf.get(item.item_id));
    return { item, own, lineId: null, plans: [], processTypes: [...new Set(own.map((operation) => operation.process.process_type_code))].sort() };
  });
  const spansOf = await lineSpans(client, plant, shifts, range);
  return new Map(shifts.map((shift) => {
    const { item, own } = shift;
    const bottleneck = bottleneckOf(own, defaultMaps.get(pairKey(plant.plantId, item.item_id)) ?? []);
    const setup = setups.find((row) => row.item_id === item.item_id);
    const { moldChangeSeconds, purgeSeconds } = changeoverOf(item.item_id, setup === undefined ? undefined : {
      moldId: setup.mold_id, cavityCount: null, activeCavityCount: null, moldChangeMinutes: setup.mold_change_minutes, purgeMinutes: setup.purge_minutes,
    }, own.some((operation) => operation.mold_required));
    return [item.item_id, {
      itemId: item.item_id, itemCode: item.item_code, itemName: item.item_name, uomCode: item.uom.uom_code,
      routingId: routingOf.get(item.item_id) as bigint, processTypes: shift.processTypes,
      stockQty: available.get(item.item_id)?.toNumber() ?? 0,
      lotSize: (item.default_production_lot_size ?? lastLotSize.get(item.item_id))?.toNumber() ?? null,
      make: bottleneck === null ? null : {
        msPerPart: (bottleneck.cycleTime.toNumber() * 1000) / bottleneck.cycleQty, setupMs: (moldChangeSeconds + purgeSeconds) * 1000, spans: spansOf(shift),
      },
    }];
  }));
}
