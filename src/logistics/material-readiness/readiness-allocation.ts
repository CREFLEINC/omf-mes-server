import { Prisma } from '@prisma/client';

import { issueWorkDate } from '../../core/calendar/issue-work-date';
import { ARRIVAL_WORK_DAYS } from '../../core/material-issue/arrival-deadline';
import { BackflushDemand, backflushDemands } from '../../core/material-issue/backflush-demand';
import { PlannedLine, pairKey, plannedLines } from '../../core/material-issue/planned-stock';
import { PRODUCTION_WAREHOUSE } from '../../core/material-issue/production-warehouse';
import { regrindCover, takeRegrind } from '../../core/material-issue/regrind-cover';
import { MaterialStock, materialStocks } from '../../core/material-issue/replenishment-source';
import { replenishmentStock } from '../../core/material-issue/replenishment-stock';
import { localDate } from '../../planning/production-plan/plan-window';
import { LineTurn, isEarlier, lineLeftovers, lineTurns } from './line-leftover';

const ZERO = new Prisma.Decimal(0);
/** 배포된 W/O — 배포 · 진행 · 보류. 배포 전에는 요청 줄이 없어 어느 생산 창고에서 나갈지 모른다. */
const RELEASED = ['RELEASED', 'IN_PROGRESS', 'SUSPENDED'];

/** 나쁜 것부터. */
export const READINESS_STATUSES = ['SHORT', 'INCOMING', 'READY'] as const;
export type ReadinessStatus = (typeof READINESS_STATUSES)[number];

export interface ReadinessLine {
  /** 생산 창고 출고 요청 줄 — 추적 W/O 는 요청 줄이 없어 0 이다. */
  requestLineId: bigint;
  workOrderId: bigint;
  workOrderNo: string;
  productionDate: string;
  arrivalDueDate: string;
  warehouseId: bigint;
  itemId: bigint;
  requiredQty: Prisma.Decimal;
  /** 같은 라인의 앞 W/O 가 다 쓰고 남겨 이 W/O 가 이어 쓸 양. */
  lineLeftoverQty: Prisma.Decimal;
  stockQty: Prisma.Decimal;
  inTransitQty: Prisma.Decimal;
  pendingIssueQty: Prisma.Decimal;
  shortageQty: Prisma.Decimal;
  /** 부족 가운데 이미 요청했지만 자재 창고에 재고가 없는 양 — 더 요청할 양은 부족에서 이것을 뺀 만큼이다. */
  requestedNoStockQty: Prisma.Decimal;
  /** 그 생산 창고가 보충을 요청할 수 있는 자재 창고의 여유. */
  materialStocks: MaterialStock[];
  statusCode: ReadinessStatus;
}

type Demand = PlannedLine & { workOrderId: bigint; workOrderNo: string; productionDate: string };

/**
 * 공장의 배포된 W/O 자재 줄마다 준비 상태(사용자 결정 2026-12-21). 저장하지 않는다. 추적 시스템 W/O 는 요청 줄 대신 남은 BOM 소요다.
 * (생산 창고, 자재)마다 생산일이 빠른 W/O 부터 같은 라인의 앞 W/O 가 남길 양 → 생산 창고 가용 → 재생재(신재 줄 · 요청 90% 까지) → 이동 중 → 출고 대기 순으로 덮는다.
 * 이관 예정은 보지 않는다 — 앞 W/O 가 남길 양을 여기서 다시 세고, 그래야 보류된 봉지가 빠진다.
 * 요청했지만 자재 창고에 재고가 없는 양은 출고 대기로 세지 않는다 — 오지 않으니 부족으로 남아야 구매가 안다(사용자 결정 2026-12-26).
 * 조회 기간과 상관없이 공장 전체로 배정한다 — 기간 앞의 W/O 가 먼저 가져간 재고를 기간 안 W/O 가 또 갖지 않게.
 * 자재로는 좁혀도 된다 — 배정이 (생산 창고, 자재)마다 따로다(재생재는 `regrindCover` 가 신재에서 스스로 찾는다).
 */
export async function readinessLines(
  db: Prisma.TransactionClient,
  plant: { plantId: bigint; timezone: string; days: 5 | 6 },
  only: { productionWarehouseId?: bigint; itemIds?: bigint[] } = {},
): Promise<ReadinessLine[]> {
  const warehouses = await db.warehouse.findMany({
    where: { plant_id: plant.plantId, warehouse_type_code: PRODUCTION_WAREHOUSE, ...(only.productionWarehouseId === undefined ? {} : { warehouse_id: only.productionWarehouseId }) },
    select: { warehouse_id: true },
  });
  if (warehouses.length === 0) return [];
  // 필요량 = 요청 − 이미 집은 양 − 다른 W/O 에서 실제로 넘겨받은 양. 집은 양은 이미 가용에서 빠졌다.
  const planned = (await plannedLines(db, { warehouseIds: warehouses.map((w) => w.warehouse_id), itemIds: only.itemIds, ignorePlans: true })).filter((line) => line.plannedQty.gt(0));
  const requested = await withWorkOrders(db, planned, plant.timezone);
  const production = new Set(warehouses.map((w) => w.warehouse_id));
  const wanted = only.itemIds === undefined ? null : new Set(only.itemIds);
  const flushed = (await backflushDemands(db, plant)).filter((d) => production.has(d.warehouseId) && (wanted === null || wanted.has(d.itemId))).map(asDemand);
  const demands = [...requested, ...flushed];
  if (demands.length === 0) return [];
  const turns = await lineTurns(db, demands.map((d) => d.workOrderId));
  const turnOf = (d: Demand) => turns.get(d.workOrderId) as LineTurn;
  const startOf = (d: Demand) => turnOf(d).startsAt?.getTime() ?? 0;
  demands.sort((a, b) => a.productionDate.localeCompare(b.productionDate) || startOf(a) - startOf(b) || a.workOrderNo.localeCompare(b.workOrderNo) || (a.requestLineId < b.requestLineId ? -1 : 1));

  const pairs = [...new Map(demands.map((d) => [pairKey(d.warehouseId, d.itemId), { plantId: plant.plantId, warehouseId: d.warehouseId, itemId: d.itemId }])).values()];
  const itemIds = [...new Set(pairs.map((pair) => pair.itemId))];
  const [stock, regrind, material, leftovers] = await Promise.all([
    replenishmentStock(db, pairs),
    regrindCover(db, requested),
    materialStocks(db, pairs),
    lineLeftovers(db, [...turns.values()].flatMap((turn) => turn.lineId ?? []), itemIds),
  ]);
  const left = new Map(pairs.map(({ warehouseId, itemId }) => {
    const s = stock.get(pairKey(warehouseId, itemId));
    const noStock = s?.noStockQty ?? ZERO;
    return [pairKey(warehouseId, itemId), {
      available: Prisma.Decimal.max(s?.availableQty ?? ZERO, ZERO), inTransit: s?.inTransitQty ?? ZERO, pending: (s?.pendingIssueQty ?? ZERO).minus(noStock), noStock,
    }];
  }));

  return demands.map((d) => {
    const pool = left.get(pairKey(d.warehouseId, d.itemId)) as Record<'available' | 'inTransit' | 'pending' | 'noStock', Prisma.Decimal>;
    const turn = turnOf(d);
    let rest = d.plannedQty;
    for (const row of leftovers) {
      if (row.itemId !== d.itemId || !isEarlier(row, turn)) continue;
      const take = Prisma.Decimal.min(rest, row.qty);
      row.qty = row.qty.minus(take);
      rest = rest.minus(take);
    }
    const lineLeftoverQty = d.plannedQty.minus(rest);
    const here = Prisma.Decimal.min(rest, pool.available);
    pool.available = pool.available.minus(here);
    rest = rest.minus(here);
    const regrindQty = takeRegrind(regrind, d, rest);
    rest = rest.minus(regrindQty);
    const stockQty = here.plus(regrindQty);
    const inTransitQty = Prisma.Decimal.min(rest, pool.inTransit);
    pool.inTransit = pool.inTransit.minus(inTransitQty);
    rest = rest.minus(inTransitQty);
    const pendingIssueQty = Prisma.Decimal.min(rest, pool.pending);
    pool.pending = pool.pending.minus(pendingIssueQty);
    const shortageQty = rest.minus(pendingIssueQty);
    const requestedNoStockQty = Prisma.Decimal.min(shortageQty, pool.noStock);
    pool.noStock = pool.noStock.minus(requestedNoStockQty);
    return {
      requestLineId: d.requestLineId,
      workOrderId: d.workOrderId,
      workOrderNo: d.workOrderNo,
      productionDate: d.productionDate,
      arrivalDueDate: issueWorkDate(d.productionDate, plant.days, ARRIVAL_WORK_DAYS),
      warehouseId: d.warehouseId,
      itemId: d.itemId,
      requiredQty: d.plannedQty,
      lineLeftoverQty,
      stockQty,
      inTransitQty,
      pendingIssueQty,
      shortageQty,
      requestedNoStockQty,
      materialStocks: material.get(pairKey(d.warehouseId, d.itemId)) ?? [],
      statusCode: shortageQty.gt(0) ? 'SHORT' : inTransitQty.plus(pendingIssueQty).gt(0) ? 'INCOMING' : 'READY',
    };
  });
}

/** 추적 W/O 수요는 요청 줄이 없다 — 요청 id 0 은 요청별 재생재 상한이 없어 재생재로 덮지 않는다. */
function asDemand(d: BackflushDemand): Demand {
  return {
    warehouseId: d.warehouseId, itemId: d.itemId, requestId: 0n, requestLineId: 0n, issueWorkDate: null, plannedQty: d.qty,
    workOrderId: d.workOrderId, workOrderNo: d.workOrderNo, productionDate: d.productionDate,
  };
}

/** 배포된 W/O 의 줄만 남기고 생산일(W/O 계획 시작일 · 공장 현지 — 없으면 출고 작업일)을 붙인다. */
async function withWorkOrders(db: Prisma.TransactionClient, lines: PlannedLine[], timezone: string): Promise<Demand[]> {
  const requests = await db.material_issue_request.findMany({
    where: { material_issue_request_id: { in: [...new Set(lines.map((l) => l.requestId))] }, work_order: { status_code: { in: RELEASED } } },
    select: { material_issue_request_id: true, work_order: { select: { work_order_id: true, work_order_no: true, planned_start_at: true } } },
  });
  const workOrderOf = new Map(requests.map((r) => [r.material_issue_request_id, r.work_order]));
  return lines.flatMap((line) => {
    const workOrder = workOrderOf.get(line.requestId);
    if (workOrder == null) return [];
    const start = workOrder.planned_start_at;
    const productionDate = start !== null ? localDate(start, timezone) : (line.issueWorkDate?.toISOString().slice(0, 10) ?? localDate(new Date(), timezone));
    return [{ ...line, workOrderId: workOrder.work_order_id, workOrderNo: workOrder.work_order_no, productionDate }];
  });
}
