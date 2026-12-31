import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { weeklyWorkingDays } from '../../app/policy/working-days';
import { DocumentStateService } from '../../core/document-state';
import { lockPairs, pairKey } from '../../core/material-issue/planned-stock';
import { arrivalLocationId } from '../../core/material-issue/production-warehouse';
import { ReplenishmentCreator, ReplenishmentLine, sourceGroups } from '../../core/material-issue/replenishment-create';
import { NumberingService } from '../../core/numbering';
import { PickingHandoverNotifier } from '../../core/picking';
import { ReadinessLine, readinessLines } from './readiness-allocation';
import { requestSources } from '../../core/material-issue/replenishment-source';
import { localDate } from '../../planning/production-plan/plan-window';
import { PrismaService } from '../../prisma/prisma.service';
import { MaterialRequestHook } from '../../production/work-order/material-request-hook';
import { lockWorkOrder } from '../../production/work-order/work-order-write.service';

const ZERO = new Prisma.Decimal(0);

interface Short { warehouseId: bigint; itemId: bigint; qty: Prisma.Decimal }

/**
 * W/O 배포 뒤 자재창고 요청 — 생산일 2근무일 전까지 생산 창고에 와 있게 배포할 때 바로 요청한다. 추적 W/O 에만 하던 것(2026-12-21)을 사람이
 * 배포한 W/O 에도 한다(사용자 결정 2026-12-26). 생산 창고가 없는 공장은 채울 창고가 없어 요청도 없다.
 *
 * 양은 자재마다 min(자재 준비의 공장 전체 부족, 이 W/O 필요량)이다 — 자재 준비는 생산일 순으로 배정해, 생산일이 빠른 W/O 를 나중에 배포하면
 * 앞서 낸 요청을 그 W/O 가 가져가 이 W/O 의 부족은 0 인데 뒤 W/O 가 모자라다. 라인에 남을 양으로 덮는 몫은 필요량에서 뺀다. 출고 자재창고는 자재 준비 화면 요청과
 * 같이 `requestSources` 가 고른다. 도착 기한과 긴급은 `arrivalDeadline` 이 정한다.
 */
@Injectable()
export class ReleaseMaterialRequest implements MaterialRequestHook {
  private readonly creator: ReplenishmentCreator;

  constructor(
    private readonly prisma: PrismaService,
    private readonly numbering: NumberingService,
    documentState: DocumentStateService,
    pickingNotices: PickingHandoverNotifier,
  ) {
    this.creator = new ReplenishmentCreator(documentState, pickingNotices);
  }

  private readonly logger = new Logger(ReleaseMaterialRequest.name);

  /**
   * 배포를 저장한 «뒤»에 부른다 — 못 만들어도 배포는 그대로고, 자재 준비에 부족으로 남아 자재 준비 화면이나 자동 보충이 다시 요청한다.
   * 배포 트랜잭션에 넣지 않는다 — 공장 전체 자재 준비 계산이 W/O 잠금을 오래 쥔다.
   */
  async afterRelease(workOrderId: bigint, actorId: number | null): Promise<void> {
    try {
      await this.requestFor(workOrderId, new Date(), actorId);
    } catch (error) {
      this.logger.warn(`W/O ${workOrderId} 배포 뒤 자재창고 요청을 만들지 못함 — ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * W/O 취소를 저장한 «뒤»에 부른다(#538) — 취소한 W/O 의 자재창고 요청에는 봉지·대차로 올린 양이 있어 다른 W/O 를 덮고 있었을 수 있다.
   * 그 요청의 품목이 모자라게 된 배포된 W/O 마다 생산일 순으로 자기 부족분만 새로 요청한다. 못 만들어도 취소는 그대로고 자재 준비에 부족으로 남는다.
   */
  async afterCancel(cancelled: readonly { workOrderId: bigint; itemIds: readonly bigint[] }[], actorId: number | null): Promise<void> {
    const itemIds = [...new Set(cancelled.flatMap((row) => row.itemIds))];
    if (itemIds.length === 0) return;
    try {
      const plants = await this.prisma.production_order.findMany({
        where: { production_plan: { some: { work_order: { some: { work_order_id: { in: cancelled.map((row) => row.workOrderId) } } } } } },
        select: { plant_id: true, plant: { select: { timezone_code: true } } },
        distinct: ['plant_id'],
      });
      const now = new Date();
      for (const { plant_id: plantId, plant } of plants) {
        const days = await weeklyWorkingDays(this.prisma, plantId, localDate(now, plant.timezone_code));
        const readiness = await readinessLines(this.prisma, { plantId, timezone: plant.timezone_code, days }, { itemIds });
        // 앞 W/O 의 새 요청이 다시 올린 양으로 뒤 W/O 를 덮을 수 있다 — 하나씩 만들고 `requestFor` 가 그때마다 다시 센다.
        for (const workOrderId of new Set(readiness.filter((line) => unrequested(line).gt(0)).map((line) => line.workOrderId))) {
          // 하나가 실패해도 나머지 W/O 는 요청한다.
          try {
            await this.requestFor(workOrderId, now, actorId, itemIds);
          } catch (error) {
            this.logger.warn(`다른 W/O 취소 뒤 W/O ${workOrderId} 의 자재창고 요청을 만들지 못함 — ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
    } catch (error) {
      this.logger.warn(`W/O ${cancelled.map((row) => row.workOrderId).join(', ')} 취소 뒤 다른 W/O 의 자재창고 요청을 만들지 못함 — ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** 만든 요청 번호. 모자란 자재가 없으면 빈 배열이다. 자재창고에 재고가 없어도 모자란 양을 모두 요청한다(사용자 결정 2026-12-26).
   * `itemIds` 를 주면 그 품목에서 이 W/O 줄에 남은 부족만 요청한다(W/O 취소 뒤). */
  async requestFor(workOrderId: bigint, now: Date = new Date(), actorId: number | null = null, itemIds?: bigint[]): Promise<string[]> {
    const workOrder = await this.prisma.work_order.findUniqueOrThrow({
      where: { work_order_id: workOrderId },
      select: { work_order_no: true, production_plan: { select: { production_order: { select: { plant_id: true } } } } },
    });
    if (workOrder.production_plan === null) return [];
    const plantId = workOrder.production_plan.production_order.plant_id;
    const { timezone_code: timezone } = await this.prisma.plant.findUniqueOrThrow({ where: { plant_id: plantId }, select: { timezone_code: true } });
    const today = localDate(now, timezone);
    const days = await weeklyWorkingDays(this.prisma, plantId, today);
    const readiness = await readinessLines(this.prisma, { plantId, timezone, days }, { itemIds });
    const own = readiness.filter((line) => line.workOrderId === workOrderId);
    if (own.length === 0) return [];
    const count = (lines: ReadinessLine[]) => (itemIds === undefined ? shortages(lines, own) : ownShortages(lines, workOrderId));
    const groups = await this.linesByWarehouse(plantId, count(readiness));
    if (groups.size === 0) return [];

    const numbered: { warehouseId: bigint; lines: ReplenishmentLine[]; requestNos: string[]; pickingNos: string[] }[] = [];
    for (const [warehouseId, lines] of groups) {
      const sheets = sourceGroups(lines).length;
      numbered.push({
        warehouseId, lines,
        // ⛔ 번호는 트랜잭션 «밖»에서 — 못 쓴 번호는 결번이다.
        requestNos: await this.numbering.nextMany('MATERIAL_ISSUE_REQUEST', plantId, today, sheets),
        pickingNos: await this.numbering.nextMany('PICKING_ORDER', plantId, today, sheets),
      });
    }
    return this.prisma.$transaction(async (tx) => {
      const made: string[] = [];
      // 이 W/O 도 그사이 취소될 수 있다 — 잠근 뒤 다시 세면 취소된 W/O 는 부족에서 빠져, 취소된 W/O 이름으로 요청이 남지 않는다.
      if (itemIds !== undefined) await lockWorkOrder(tx, Number(workOrderId));
      for (const group of await this.stillShort(tx, { plantId, timezone, days }, count, numbered)) {
        const sources = sourceGroups(group.lines);
        const result = await this.creator.write(tx, {
          productionWarehouseId: group.warehouseId,
          destinationLocationId: await arrivalLocationId(tx, group.warehouseId),
          issueWorkDate: today,
          origin: 'AUTO',
          lines: group.lines,
          remarks: `${itemIds === undefined ? 'W/O 배포' : 'W/O 취소 재요청'} — ${workOrder.work_order_no}`,
          demandWorkOrderId: workOrderId,
          actorId,
          now,
        }, { requestNos: group.requestNos, pickingNos: group.pickingNos });
        for (const request of result.requests) made.push(group.requestNos[sources.indexOf(request.sourceWarehouseId)]);
      }
      return made;
    });
  }

  /**
   * (창고, 자재)를 잠근 뒤 부족을 다시 세어 줄인 묶음 — 여러 W/O 를 한꺼번에 배포하면 서로의 요청을 못 본 채 같은 부족을 두 번 요청한다.
   * 도착 · 출고 창고를 한 번에 잠근다 — 나눠 잠그면 두 창고를 거꾸로 잡은 요청과 서로 기다린다.
   */
  private async stillShort<T extends { warehouseId: bigint; lines: ReplenishmentLine[] }>(
    tx: Prisma.TransactionClient, plant: { plantId: bigint; timezone: string; days: 5 | 6 }, count: (lines: ReadinessLine[]) => Short[], groups: T[],
  ): Promise<T[]> {
    await lockPairs(tx, groups.flatMap(({ warehouseId, lines }) => lines.flatMap(({ itemId, sourceWarehouseId }) => [
      { warehouseId, itemId }, { warehouseId: sourceWarehouseId, itemId },
    ])));
    const itemIds = [...new Set(groups.flatMap((group) => group.lines.map((line) => line.itemId)))];
    const open = new Map(count(await readinessLines(tx, plant, { itemIds })).map((row) => [pairKey(row.warehouseId, row.itemId), row.qty]));
    return groups
      .map((group) => ({
        ...group,
        lines: group.lines
          .map((line) => ({ line, qty: Prisma.Decimal.min(line.requestedQty, open.get(pairKey(group.warehouseId, line.itemId)) ?? ZERO) }))
          .map(({ line, qty }) => ({ ...line, requestedQty: qty, demandQty: qty }))
          .filter((line) => line.requestedQty.gt(0)),
      }))
      .filter((group) => group.lines.length > 0);
  }

  /** 생산 창고마다 요청 줄. 기본 자재 창고가 없고 어느 자재창고에도 재고가 없는 자재는 빼고 자재 준비에 부족으로 남긴다. */
  private async linesByWarehouse(plantId: bigint, short: Short[]): Promise<Map<bigint, ReplenishmentLine[]>> {
    const groups = new Map<bigint, ReplenishmentLine[]>();
    if (short.length === 0) return groups;
    const itemIds = [...new Set(short.map((line) => line.itemId))];
    const [items, sourceFor] = await Promise.all([
      this.prisma.item.findMany({ where: { item_id: { in: itemIds } }, select: { item_id: true, base_uom_id: true } }),
      requestSources(this.prisma, plantId, [...new Set(short.map((line) => line.warehouseId))], itemIds),
    ]);
    const uomOf = new Map(items.map((item) => [item.item_id, item.base_uom_id]));
    for (const line of short) {
      const { demandWarehouseId: source } = sourceFor(line.warehouseId, line.itemId);
      const uomId = uomOf.get(line.itemId);
      if (source === undefined || uomId === undefined) continue;
      const lines = groups.get(line.warehouseId) ?? [];
      lines.push({ itemId: line.itemId, uomId, sourceWarehouseId: source, requestedQty: line.qty, demandQty: line.qty });
      groups.set(line.warehouseId, lines);
    }
    return groups;
  }
}

/** (생산 창고, 자재)마다 min(공장 전체 부족 합 − 이미 요청했지만 재고가 없는 양, 이 W/O 필요량 − 라인에 남을 양). 0 이면 뺀다. */
function shortages(readiness: ReadinessLine[], own: ReadinessLine[]): Short[] {
  const shortOf = new Map<string, Prisma.Decimal>();
  for (const line of readiness) {
    const key = pairKey(line.warehouseId, line.itemId);
    shortOf.set(key, (shortOf.get(key) ?? ZERO).plus(line.shortageQty).minus(line.requestedNoStockQty));
  }
  const need = new Map<string, { warehouseId: bigint; itemId: bigint; qty: Prisma.Decimal }>();
  for (const line of own) {
    const key = pairKey(line.warehouseId, line.itemId);
    const seen = need.get(key);
    need.set(key, { warehouseId: line.warehouseId, itemId: line.itemId, qty: (seen?.qty ?? ZERO).plus(line.requiredQty).minus(line.lineLeftoverQty) });
  }
  return [...need].flatMap(([key, row]) => {
    const qty = Prisma.Decimal.min(shortOf.get(key) ?? ZERO, row.qty);
    return qty.gt(0) ? [{ ...row, qty }] : [];
  });
}

/** 아직 요청하지 않은 부족 — 이미 요청했지만 자재 창고에 재고가 없는 양을 뺀다. */
const unrequested = (line: ReadinessLine): Prisma.Decimal => line.shortageQty.minus(line.requestedNoStockQty);

/** (생산 창고, 자재)마다 이 W/O 줄에 남은 아직 요청하지 않은 부족. 0 이면 뺀다. */
function ownShortages(readiness: ReadinessLine[], workOrderId: bigint): Short[] {
  const result = new Map<string, Short>();
  for (const line of readiness.filter((row) => row.workOrderId === workOrderId)) {
    const key = pairKey(line.warehouseId, line.itemId);
    result.set(key, { warehouseId: line.warehouseId, itemId: line.itemId, qty: (result.get(key)?.qty ?? ZERO).plus(unrequested(line)) });
  }
  return [...result.values()].filter((row) => row.qty.gt(0));
}
