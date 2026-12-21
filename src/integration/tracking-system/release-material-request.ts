import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { weeklyWorkingDays } from '../../app/policy/working-days';
import { DocumentStateService } from '../../core/document-state';
import { pairKey } from '../../core/material-issue/planned-stock';
import { arrivalLocationId } from '../../core/material-issue/production-warehouse';
import { ReplenishmentCreator, ReplenishmentLine, sourceGroups } from '../../core/material-issue/replenishment-create';
import { NumberingService } from '../../core/numbering';
import { PickingHandoverNotifier } from '../../core/picking';
import { ReadinessLine, readinessLines } from '../../logistics/material-readiness/readiness-allocation';
import { freestMaterialWarehouses } from '../../logistics/replenishment/replenishment-decide';
import { localDate, zonedToUtc } from '../../planning/production-plan/plan-window';
import { PrismaService } from '../../prisma/prisma.service';

const ZERO = new Prisma.Decimal(0);

/**
 * 추적 W/O 배포 뒤 자재창고 요청(사용자 결정 2026-12-21 · D3·D4·D6). 추적 W/O 는 생산창고 출고 요청이 없고 실적 때 차감 창고에서 바로
 * 빠진다 — 생산일 2근무일 전까지 차감 창고에 와 있게 배포할 때 자재창고에 요청한다. 차감 창고 정책이 없는 공장(PL11)은 수요가 없어 요청도 없다.
 *
 * 양은 자재마다 min(자재 준비의 공장 전체 부족, 이 W/O 필요량)이다 — 자재 준비는 생산일 순으로 배정해, 생산일이 빠른 W/O 를 나중에 배포하면
 * 앞서 낸 요청을 그 W/O 가 가져가 이 W/O 의 부족은 0 인데 뒤 W/O 가 모자라다. 출고 자재창고는 관리 품목이면 그 값, 아니면 쓸 수 있는 양이
 * 가장 많은 자재창고(자재 준비 화면 요청과 같다). 필요 시각은 이 W/O 의 도착 기한(D-2) 0시(공장 현지)다.
 */
@Injectable()
export class ReleaseMaterialRequest {
  private readonly creator: ReplenishmentCreator;

  constructor(
    private readonly prisma: PrismaService,
    private readonly numbering: NumberingService,
    documentState: DocumentStateService,
    pickingNotices: PickingHandoverNotifier,
  ) {
    this.creator = new ReplenishmentCreator(documentState, pickingNotices);
  }

  /** 만든 요청 번호. 모자란 자재가 없거나 어느 자재창고에도 보낼 재고가 없으면 빈 배열이다. */
  async requestFor(workOrderId: bigint, now: Date = new Date()): Promise<string[]> {
    const workOrder = await this.prisma.work_order.findUniqueOrThrow({
      where: { work_order_id: workOrderId },
      select: { work_order_no: true, production_plan: { select: { created_automatically: true, production_order: { select: { plant_id: true } } } } },
    });
    if (workOrder.production_plan?.created_automatically !== true) return [];
    const plantId = workOrder.production_plan.production_order.plant_id;
    const { timezone_code: timezone } = await this.prisma.plant.findUniqueOrThrow({ where: { plant_id: plantId }, select: { timezone_code: true } });
    const today = localDate(now, timezone);
    const days = await weeklyWorkingDays(this.prisma, plantId, today);
    const readiness = await readinessLines(this.prisma, { plantId, timezone, days });
    const own = readiness.filter((line) => line.workOrderId === workOrderId);
    if (own.length === 0) return [];
    const groups = await this.linesByWarehouse(plantId, shortages(readiness, own));
    if (groups.size === 0) return [];

    const numbered: { warehouseId: bigint; lines: ReplenishmentLine[]; sources: bigint[]; requestNos: string[]; pickingNos: string[] }[] = [];
    for (const [warehouseId, lines] of groups) {
      const sources = sourceGroups(lines);
      numbered.push({
        warehouseId, lines, sources,
        // ⛔ 번호는 트랜잭션 «밖»에서 — 못 쓴 번호는 결번이다.
        requestNos: await this.numbering.nextMany('MATERIAL_ISSUE_REQUEST', plantId, today, sources.length),
        pickingNos: await this.numbering.nextMany('PICKING_ORDER', plantId, today, sources.length),
      });
    }
    // 한 W/O 는 생산일이 하나다 — 도착 기한도 하나다.
    const requiredAt = zonedToUtc(own[0].arrivalDueDate, '00:00:00', timezone);
    return this.prisma.$transaction(async (tx) => {
      const made: string[] = [];
      for (const group of numbered) {
        const result = await this.creator.write(tx, {
          productionWarehouseId: group.warehouseId,
          destinationLocationId: await arrivalLocationId(tx, group.warehouseId),
          issueWorkDate: today,
          origin: 'AUTO',
          lines: group.lines,
          remarks: `W/O 배포 — ${workOrder.work_order_no}`,
          requiredAt,
          demandWorkOrderId: workOrderId,
          actorId: null,
          now,
        }, { requestNos: group.requestNos, pickingNos: group.pickingNos });
        for (const request of result.requests) made.push(group.requestNos[group.sources.indexOf(request.sourceWarehouseId)]);
      }
      return made;
    });
  }

  /** 생산 창고마다 요청 줄. 어느 자재창고에도 쓸 수 있는 양이 없는 자재는 빼고 자재 준비에 부족으로 남긴다 — 자동 보충 러너가 다시 본다. */
  private async linesByWarehouse(plantId: bigint, short: { warehouseId: bigint; itemId: bigint; qty: Prisma.Decimal }[]): Promise<Map<bigint, ReplenishmentLine[]>> {
    const groups = new Map<bigint, ReplenishmentLine[]>();
    if (short.length === 0) return groups;
    const itemIds = [...new Set(short.map((line) => line.itemId))];
    const [items, managed, freest] = await Promise.all([
      this.prisma.item.findMany({ where: { item_id: { in: itemIds } }, select: { item_id: true, base_uom_id: true } }),
      this.prisma.replenishment_item.findMany({
        where: { warehouse_id: { in: [...new Set(short.map((line) => line.warehouseId))] }, item_id: { in: itemIds } },
        select: { warehouse_id: true, item_id: true, source_warehouse_id: true },
      }),
      freestMaterialWarehouses(this.prisma, plantId, itemIds),
    ]);
    const uomOf = new Map(items.map((item) => [item.item_id, item.base_uom_id]));
    const managedSource = new Map(managed.map((row) => [pairKey(row.warehouse_id, row.item_id), row.source_warehouse_id]));
    for (const line of short) {
      const source = managedSource.get(pairKey(line.warehouseId, line.itemId)) ?? freest.get(line.itemId);
      const uomId = uomOf.get(line.itemId);
      if (source === undefined || uomId === undefined) continue;
      const lines = groups.get(line.warehouseId) ?? [];
      lines.push({ itemId: line.itemId, uomId, sourceWarehouseId: source, requestedQty: line.qty });
      groups.set(line.warehouseId, lines);
    }
    return groups;
  }
}

/** (생산 창고, 자재)마다 min(공장 전체 부족 합, 이 W/O 필요량). 0 이면 뺀다. */
function shortages(readiness: ReadinessLine[], own: ReadinessLine[]): { warehouseId: bigint; itemId: bigint; qty: Prisma.Decimal }[] {
  const shortOf = new Map<string, Prisma.Decimal>();
  for (const line of readiness) {
    const key = pairKey(line.warehouseId, line.itemId);
    shortOf.set(key, (shortOf.get(key) ?? ZERO).plus(line.shortageQty));
  }
  const need = new Map<string, { warehouseId: bigint; itemId: bigint; qty: Prisma.Decimal }>();
  for (const line of own) {
    const key = pairKey(line.warehouseId, line.itemId);
    const seen = need.get(key);
    need.set(key, { warehouseId: line.warehouseId, itemId: line.itemId, qty: (seen?.qty ?? ZERO).plus(line.requiredQty) });
  }
  return [...need].flatMap(([key, row]) => {
    const qty = Prisma.Decimal.min(shortOf.get(key) ?? ZERO, row.qty);
    return qty.gt(0) ? [{ ...row, qty }] : [];
  });
}
