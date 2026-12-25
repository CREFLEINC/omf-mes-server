import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { weeklyWorkingDays } from '../../app/policy/working-days';
import { ContractException, ERROR_CODE, ErrorItem, field } from '../../common/errors';
import { DocumentStateService } from '../../core/document-state';
import { arrivalLocationId } from '../../core/material-issue/production-warehouse';
import { ReplenishmentCreator, ReplenishmentLine } from '../../core/material-issue/replenishment-create';
import { NumberingService } from '../../core/numbering';
import { PickingHandoverNotifier } from '../../core/picking';
import { localDate, zonedToUtc } from '../../planning/production-plan/plan-window';
import { PrismaService } from '../../prisma/prisma.service';
import { freestMaterialWarehouses } from '../replenishment/replenishment-decide';
import { throwIfAny } from '../replenishment/replenishment-rules';
import { assertRange } from './material-readiness-query.service';
import { ReadinessLine, readinessLines } from './readiness-allocation';

export interface ReadinessRequestBody {
  plantId: number;
  productionDateFrom: string;
  productionDateTo: string;
  lines: { productionWarehouseId: number; itemId: number; requestedQty: number; carryUnitCount: number | null; workOrderId: number | null }[];
}

/** (생산 창고, 출고 자재 창고) 하나 = 요청 한 장. 같은 자재는 한 줄로 더한다. */
interface Group {
  productionWarehouseId: bigint;
  sourceWarehouseId: bigint;
  lines: Map<bigint, ReplenishmentLine>;
  due: string | null;
  workOrderNos: Set<string>;
}

/**
 * 자재 준비 화면에서 보충 요청(사용자 결정 2026-12-21). W/O 를 지정해도 배정은 생산일 순 그대로다 — 생산 창고 재고는
 * 먼저 돌리는 W/O 가 집어 가므로 「누구 몫」 표시는 도착하면 사라진다. 지정한 W/O 는 필요 시각(그 W/O 의 도착 기한)과
 * 비고, 자재창고에 보일 W/O(`demandWorkOrderIds`)에만 쓴다. 지정하지 않은 줄은 조회 기간에 이 자재가 모자란 W/O 를 보인다(사용자 결정 2026-12-25).
 */
@Injectable()
export class MaterialReadinessRequestService {
  private readonly creator: ReplenishmentCreator;

  constructor(
    private readonly prisma: PrismaService,
    private readonly numbering: NumberingService,
    documentState: DocumentStateService,
    pickingNotices: PickingHandoverNotifier,
  ) {
    this.creator = new ReplenishmentCreator(documentState, pickingNotices);
  }

  async create(body: ReadinessRequestBody, appUserId: number): Promise<{ issueRequestNos: string[]; requestedItemCount: number }> {
    assertRange(body);
    const plantId = BigInt(body.plantId);
    const plant = await this.prisma.plant.findUnique({ where: { plant_id: plantId }, select: { timezone_code: true } });
    if (plant === null) throw new ContractException(HttpStatus.BAD_REQUEST, [field('plantId', ERROR_CODE.INVALID, '없는 공장입니다.')]);
    const now = new Date();
    const today = localDate(now, plant.timezone_code);
    const days = await weeklyWorkingDays(this.prisma, plantId, today);
    const demand = await readinessLines(this.prisma, { plantId, timezone: plant.timezone_code, days });
    const groups = await this.groups(body, plantId, demand);

    // ⛔ 번호는 트랜잭션 «밖»에서 — 요청 장 수만큼. 기간 축은 공장 오늘(본문에 업무일이 없다).
    const requestNos = await this.numbering.nextMany('MATERIAL_ISSUE_REQUEST', plantId, today, groups.length);
    const pickingNos = await this.numbering.nextMany('PICKING_ORDER', plantId, today, groups.length);
    const created = await this.prisma.$transaction(async (tx) => {
      const made: { requestNo: string; lineCount: number }[] = [];
      for (const [index, group] of groups.entries()) {
        const result = await this.creator.write(
          tx,
          {
            productionWarehouseId: group.productionWarehouseId,
            destinationLocationId: await arrivalLocationId(tx, group.productionWarehouseId),
            issueWorkDate: today,
            origin: 'DIRECT',
            lines: [...group.lines.values()],
            remarks: group.workOrderNos.size === 0 ? null : `자재 준비 — W/O ${[...group.workOrderNos].join(', ')}`,
            requiredAt: group.due === null ? null : zonedToUtc(group.due, '00:00:00', plant.timezone_code),
            actorId: appUserId,
            now,
          },
          { requestNos: [requestNos[index]], pickingNos: [pickingNos[index]] },
        );
        for (const request of result.requests) made.push({ requestNo: requestNos[index], lineCount: request.lines.length });
      }
      if (made.length === 0) {
        throw new ContractException(HttpStatus.CONFLICT, [
          { scope: 'screen', code: ERROR_CODE.PLANNED_STOCK_CONFLICT, message: '자재 창고에 보낼 수 있는 남은 수량이 없습니다.' },
        ]);
      }
      return made;
    });
    return { issueRequestNos: created.map((r) => r.requestNo), requestedItemCount: created.reduce((sum, r) => sum + r.lineCount, 0) };
  }

  /** 줄 검사 · 출고 자재 창고(관리 품목은 그 값, 아니면 쓸 수 있는 양이 가장 많은 자재창고) · 필요 시각. 틀린 줄을 모아 한 번에 400. */
  private async groups(body: ReadinessRequestBody, plantId: bigint, demand: ReadinessLine[]): Promise<Group[]> {
    const itemIds = [...new Set(body.lines.map((l) => BigInt(l.itemId)))];
    const warehouseIds = [...new Set(body.lines.map((l) => BigInt(l.productionWarehouseId)))];
    const [items, warehouses, managed] = await Promise.all([
      this.prisma.item.findMany({ where: { item_id: { in: itemIds }, is_active: true }, select: { item_id: true, base_uom_id: true } }),
      this.prisma.warehouse.findMany({
        where: { warehouse_id: { in: warehouseIds }, plant_id: plantId, warehouse_type_code: 'PRODUCTION', is_active: true },
        select: { warehouse_id: true },
      }),
      this.prisma.replenishment_item.findMany({ where: { warehouse_id: { in: warehouseIds }, item_id: { in: itemIds } }, select: { warehouse_id: true, item_id: true, source_warehouse_id: true } }),
    ]);
    const uomOf = new Map(items.map((i) => [i.item_id, i.base_uom_id]));
    const production = new Set(warehouses.map((w) => w.warehouse_id));
    const managedSource = new Map(managed.map((m) => [`${m.warehouse_id}:${m.item_id}`, m.source_warehouse_id]));
    const freest = await freestMaterialWarehouses(this.prisma, plantId, itemIds);
    const errors: ErrorItem[] = [];
    const seen = new Set<string>();
    const groups = new Map<string, Group>();
    body.lines.forEach((input, index) => {
      const at = (name: string) => `lines[${index}].${name}`;
      const warehouseId = BigInt(input.productionWarehouseId);
      const itemId = BigInt(input.itemId);
      const workOrderId = input.workOrderId === null ? null : BigInt(input.workOrderId);
      if (!production.has(warehouseId)) return errors.push(field(at('productionWarehouseId'), ERROR_CODE.INVALID, '이 공장의 생산 창고가 아닙니다.'));
      const uomId = uomOf.get(itemId);
      if (uomId === undefined) return errors.push(field(at('itemId'), ERROR_CODE.INVALID, '사용 중인 품목이 아닙니다.'));
      if (input.carryUnitCount !== null) return errors.push(field(at('carryUnitCount'), ERROR_CODE.INVALID, '운반 단위를 쓰지 않는 품목입니다.'));
      const key = `${warehouseId}:${itemId}:${workOrderId ?? '-'}`;
      if (seen.has(key)) return errors.push(field(at('itemId'), ERROR_CODE.INVALID, '같은 생산 창고 · 자재 · W/O 의 줄이 이미 있습니다.'));
      seen.add(key);
      const uses = demand.filter((d) => d.warehouseId === warehouseId && d.itemId === itemId);
      const own = workOrderId === null ? [] : uses.filter((d) => d.workOrderId === workOrderId);
      if (workOrderId !== null && own.length === 0) {
        return errors.push(field(at('workOrderId'), ERROR_CODE.INVALID, '이 생산 창고에서 이 자재를 아직 받아야 하는 배포된 W/O 가 아닙니다.'));
      }
      const source = managedSource.get(`${warehouseId}:${itemId}`) ?? freest.get(itemId);
      if (source === undefined) return errors.push(field(at('itemId'), ERROR_CODE.INVALID, '어느 자재 창고에도 보낼 수 있는 재고가 없습니다.'));
      // 필요 시각 — 지정한 W/O 의 도착 기한, 아니면 조회 기간 안에서 이 자재를 쓰는 W/O 의 가장 이른 도착 기한.
      const inRange = uses.filter((d) => d.productionDate >= body.productionDateFrom && d.productionDate <= body.productionDateTo);
      const [due = null] = (workOrderId === null ? inRange : own).map((d) => d.arrivalDueDate).sort();
      const groupKey = `${warehouseId}:${source}`;
      const group = groups.get(groupKey) ?? { productionWarehouseId: warehouseId, sourceWarehouseId: source, lines: new Map(), due: null, workOrderNos: new Set<string>() };
      const line = group.lines.get(itemId);
      const askedFor = (workOrderId === null ? inRange.filter((d) => d.shortageQty.gt(0)) : own).map((d) => d.workOrderId);
      group.lines.set(itemId, {
        itemId, uomId, sourceWarehouseId: source, requestedQty: new Prisma.Decimal(input.requestedQty).plus(line?.requestedQty ?? 0),
        demandWorkOrderIds: [...(line?.demandWorkOrderIds ?? []), ...askedFor],
      });
      if (due !== null && (group.due === null || due < group.due)) group.due = due;
      if (own.length > 0) group.workOrderNos.add(own[0].workOrderNo);
      groups.set(groupKey, group);
      return 0;
    });
    throwIfAny(errors);
    return [...groups.values()];
  }
}
