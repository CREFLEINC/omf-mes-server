import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ERROR_CODE, field, one } from '../../common/errors';
import { shiftsForProcessTypes } from '../../mdm/shift/shift-process-type';
import { PrismaService } from '../../prisma/prisma.service';
import { SchedulePlant } from '../line-schedule/line-schedule.service';
import { scopedPlantIds } from '../production-order/production-order-scope';
import { defaultBomOf, readMastersOf } from '../production-plan/master-choice';
import { ProductionPlanCreate, planScopeWhere } from '../production-plan/production-plan.service';
import { addDays, localDate, shiftWindow } from '../production-plan/plan-window';
import { capacityShifts } from '../working-day/working-day-resolve';
import { AssemblyRun, Distribution, FreeLine, Hold, PlacedLot, chooseLines, distribute, runAssembly, unneededLines } from './part-distribute';
import { OpenOrder, ShiftAt, readFreeLines, readOpenOrders } from './part-line-reader';
import { Part } from './part-reader';
import { PartPlan, loadPartPlans } from './part-requirement.service';

export interface PartDistributeBody {
  productionPlanId: number;
  itemId: number;
  /** 쓸 사출라인 — 비우면 서버가 고른다. */
  lineIds?: number[];
}

export type PartDistribution = Awaited<ReturnType<PartDistributeService['distribute']>>;

/** 모자란 사출 부품을 사출라인들에 나눠 맡겨 본다 — 저장하지 않는다. 화면이 `drafts` 를 생산계획 등록으로 보낸다(사용자 결정 2026-12-29). */
@Injectable()
export class PartDistributeService {
  constructor(private readonly prisma: PrismaService) {}

  async distribute(body: PartDistributeBody, actorUserId: number, now: Date = new Date()) {
    const { plant, planDate } = await this.planOf(body, await scopedPlantIds(this.prisma, actorUserId));
    const { lines: scheduled, entries, plans, range } = await loadPartPlans(this.prisma, plant, { from: planDate, to: planDate }, now);
    const entry = entries.find(({ plan }) => plan.row.production_plan_id === BigInt(body.productionPlanId));
    if (entry === undefined) throw one(field('productionPlanId', ERROR_CODE.INVALID, '끝났거나 오래 멈춘 계획입니다.'));
    const own = plans.get(entry) ?? [];
    const target = own.find(({ part }) => part.itemId === BigInt(body.itemId));
    if (target === undefined) throw one(field('itemId', ERROR_CODE.INVALID, '이 조립이 쓰는 사내 생산 부품이 아닙니다.'));
    const { startAt, workMs } = assemblyOf(target);
    const { part, share } = target;
    const { lotSize, msPerPart } = share.shortageQty > 0 ? makeOf(part) : { lotSize: part.lotSize ?? 0, msPerPart: 0 };

    const shifts = shiftsForProcessTypes((await capacityShifts(this.prisma, [plant.plantId])).get(plant.plantId) ?? [], part.processTypes);
    if (shifts.length === 0) throw one(field('itemId', ERROR_CODE.STATE_LOCKED, '이 부품의 공정에 쓰는 교대가 없습니다.'));
    const shiftAt = shiftFinder(shifts, plant.timezone);
    const lines = await readFreeLines(this.prisma, plant, { ...part, msPerPart }, scheduled, range, shiftAt, now);
    const picked = pickLines(lines, body.lineIds);

    const place = (chosen: readonly FreeLine[]) => {
      const made = distribute(chosen, share.shortageQty, lotSize);
      return { ...made, run: runAssembly(entry.spans, startAt, workMs, holdsOf(own, target, made)) };
    };
    // 다 못 맡기면 덜 남기는 쪽이 먼저다.
    const endAtOf = (chosen: readonly FreeLine[]): number => {
      const { unplacedQty, run } = place(chosen);
      return unplacedQty > 0 ? Number.MAX_SAFE_INTEGER / 2 + unplacedQty : run.endAt ?? Infinity;
    };
    const chosen = picked ?? (share.shortageQty > 0 ? chooseLines(lines, endAtOf) : []);
    const { lots, unplacedQty, run } = place(chosen);
    const orders = await readOpenOrders(this.prisma, plant.plantId, part.itemId);
    const { boms } = await readMastersOf(this.prisma, [{ plantId: plant.plantId, itemId: part.itemId }], now);
    const bomId = defaultBomOf((boms.get(part.itemId) ?? []).map((bom) => bom.bom_id));
    if (share.shortageQty > 0 && orders.length > 0 && bomId === null) throw one(field('itemId', ERROR_CODE.STATE_LOCKED, '기본 BOM 이 없습니다.'));
    const { drafts, used, orderShortageQty } = draftsOf(lots, orders, shiftAt, { bomId: Number(bomId), routingId: Number(part.routingId) });

    return {
      calculatedAt: now.toISOString(),
      shortageQty: share.shortageQty,
      lotSize: part.lotSize,
      lines: lines.map((line) => lineView(line, chosen.includes(line), lots.get(line.lineId) ?? [])),
      unneededLineIds: share.shortageQty > 0 ? unneededLines(chosen, endAtOf).map((line) => Number(line.lineId)) : [],
      unplacedQty,
      assembly: assemblyView(run),
      orders: orders.filter((order) => (used.get(order) ?? 0) > 0)
        .map((order) => ({ productionOrderId: Number(order.productionOrderId), productionOrderNo: order.productionOrderNo, qty: used.get(order) as number })),
      orderShortageQty,
      drafts,
    };
  }

  private async planOf(body: PartDistributeBody, scope: bigint[] | null): Promise<{ plant: SchedulePlant; planDate: string }> {
    const row = await this.prisma.production_plan.findFirst({
      where: { production_plan_id: BigInt(body.productionPlanId), ...planScopeWhere(scope) },
      select: { plan_date: true, production_order: { select: { plant: { select: { plant_id: true, timezone_code: true } } } } },
    });
    if (row === null) throw one(field('productionPlanId', ERROR_CODE.INVALID, '없는 생산계획입니다.'));
    const { plant } = row.production_order;
    return { plant: { plantId: plant.plant_id, timezone: plant.timezone_code }, planDate: row.plan_date.toISOString().slice(0, 10) };
  }
}

function assemblyOf({ entry }: PartPlan): { startAt: number; workMs: number } {
  if (entry.resumeAt === null || entry.plan.remainingMs === null) {
    throw one(field('productionPlanId', ERROR_CODE.STATE_LOCKED, '조립 계획의 예상 시각을 알 수 없습니다. 표준 C/T 를 확인하세요.'));
  }
  return { startAt: entry.resumeAt, workMs: entry.plan.remainingMs };
}

function makeOf(part: Part): { lotSize: number; msPerPart: number } {
  if (part.lotSize === null) throw one(field('itemId', ERROR_CODE.STATE_LOCKED, 'LOT 크기가 없습니다.'));
  if (part.make === null) throw one(field('itemId', ERROR_CODE.STATE_LOCKED, '표준 C/T 가 없습니다.'));
  return { lotSize: part.lotSize, msPerPart: part.make.msPerPart };
}

function pickLines(lines: readonly FreeLine[], lineIds: readonly number[] | undefined): FreeLine[] | null {
  if (lineIds === undefined) return null;
  const ids = new Set(lineIds.map(BigInt));
  const picked = lines.filter((line) => ids.has(line.lineId));
  if (picked.length < ids.size) throw one(field('lineIds', ERROR_CODE.INVALID, '이 부품을 만들 수 없는 라인이 있습니다.'));
  return picked;
}

/** 조립이 부품을 기다리는 자리 — 다른 부품은 이미 계획된 LOT 만 보고, 모자라거나 나오는 때를 모르는 것은 제때 온다고 본다. */
function holdsOf(parts: readonly PartPlan[], target: PartPlan, made: Distribution): Hold[] {
  return parts.flatMap((part) => {
    if (part.demand === null) return [];
    const { msPerPart } = part.demand;
    const fresh = part === target ? [...made.lots.values()].flat().map((lot) => ({ qty: lot.qty, at: lot.readyAt })) : [];
    let before = part.share.stockQty;
    return [...part.share.takes.map(({ lot, qty }) => ({ qty, at: lot.at })), ...fresh]
      .sort((a, b) => (a.at ?? Infinity) - (b.at ?? Infinity) || 0)
      .flatMap(({ qty, at }) => {
        const afterMs = before * msPerPart;
        before += qty;
        return at === null ? [] : [{ afterMs, at }];
      });
  });
}

/** 그 순간이 든 교대 — 겹치면 늦게 시작한 교대. */
function shiftFinder(shifts: readonly { shiftId: bigint; startTime: string; endTime: string }[], timezone: string): ShiftAt {
  return (at) => {
    const today = localDate(new Date(at), timezone);
    const windows = [today, addDays(today, -1)].flatMap((planDate) => shifts.map((shift) => {
      const window = shiftWindow(planDate, shift, timezone);
      return { planDate, shiftId: shift.shiftId, startAt: window.plannedStartAt.getTime(), endAt: window.plannedEndAt.getTime() };
    })).filter((window) => window.startAt <= at).sort((a, b) => Number(b.endAt > at) - Number(a.endAt > at) || b.startAt - a.startAt);
    return windows[0];
  };
}

/**
 * 라인·교대마다 초안 하나 — LOT 은 만들기 시작한 교대에, 준비부터 하는 LOT 은 준비를 시작한 교대에 넣는다. 그래야 저장한 뒤의 예상 시각이 여기서 낸 시각과 같다.
 * ERP W/O 는 먼저 받은 것부터 쓰고, 남은 수량을 넘는 양은 초안에 넣지 않는다.
 */
function draftsOf(lots: Distribution['lots'], orders: readonly OpenOrder[], shiftAt: ShiftAt, master: { bomId: number; routingId: number }) {
  const slots = new Map<string, { lineId: bigint; at: number; planDate: string; shiftId: bigint; qty: number }>();
  for (const [lineId, placed] of lots) {
    for (const lot of placed) {
      const at = lot.setupStartAt ?? lot.startAt;
      const { planDate, shiftId } = shiftAt(at);
      const key = [lineId, planDate, shiftId].join(':');
      const slot = slots.get(key) ?? { lineId, at, planDate, shiftId, qty: 0 };
      slots.set(key, { ...slot, qty: slot.qty + lot.qty });
    }
  }
  const left = orders.map((order) => ({ order, qty: order.remainingQty }));
  const used = new Map<OpenOrder, number>();
  const drafts: ProductionPlanCreate[] = [];
  let orderShortageQty = 0;
  for (const slot of [...slots.values()].sort((a, b) => a.at - b.at || Number(a.lineId - b.lineId))) {
    let qty = new Prisma.Decimal(slot.qty);
    for (const row of left) {
      const take = Prisma.Decimal.min(row.qty, qty);
      if (take.lte(0)) continue;
      row.qty = row.qty.minus(take);
      qty = qty.minus(take);
      used.set(row.order, take.plus(used.get(row.order) ?? 0).toNumber());
      drafts.push({
        productionOrderId: Number(row.order.productionOrderId), planDate: slot.planDate, plannedQty: take.toNumber(), uomId: Number(row.order.uomId), ...master,
        plannedLineId: Number(slot.lineId), plannedShiftId: Number(slot.shiftId), planDateSourceCode: 'SYSTEM',
      });
    }
    orderShortageQty = qty.plus(orderShortageQty).toNumber();
  }
  return { drafts, used, orderShortageQty };
}

const at = (ms: number | null | undefined): string | null => (ms === null || ms === undefined ? null : new Date(ms).toISOString());

function lineView(line: FreeLine, selected: boolean, lots: readonly PlacedLot[]) {
  return {
    productionLineId: Number(line.lineId),
    freeAt: at(line.gaps[0]?.from),
    selected,
    qty: lots.reduce((sum, lot) => sum + lot.qty, 0),
    setupStartAt: at(lots[0]?.setupStartAt),
    startAt: at(lots[0]?.startAt),
    endAt: at(lots.at(-1)?.readyAt),
    lots: lots.map((lot) => ({ qty: lot.qty, readyAt: at(lot.readyAt) as string })),
  };
}

function assemblyView({ endAt, waits }: AssemblyRun) {
  return {
    expectedEndAt: at(endAt),
    waitMinutes: Math.ceil(waits.reduce((sum, wait) => sum + wait.to - wait.from, 0) / 60_000),
    waits: waits.map((wait) => ({ from: at(wait.from) as string, to: at(wait.to) as string })),
  };
}
