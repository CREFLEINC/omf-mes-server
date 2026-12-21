import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { weeklyWorkingDays } from '../../app/policy/working-days';
import { ContractException, ERROR_CODE, field } from '../../common/errors';
import { PageMeta, pageRequest, pagedResponse } from '../../common/pagination';
import { localDate } from '../../planning/production-plan/plan-window';
import { PrismaService } from '../../prisma/prisma.service';
import { READINESS_STATUSES, ReadinessLine, ReadinessStatus, readinessLines } from './readiness-allocation';

export interface ReadinessQuery {
  plantId: number;
  productionDateFrom: string;
  productionDateTo: string;
  productionWarehouseId?: number;
  workOrderNo?: string;
  itemId?: number;
  statusCode?: ReadinessStatus;
  page?: number;
  size?: number;
}

type DueCode = 'OVERDUE' | 'TODAY' | 'LATER';
type StatusCounts = Record<ReadinessStatus, number>;

/** 계약 `MaterialReadinessLine`. 운반 단위는 만들지 않는다(사용자 결정 2026-12-21) — 늘 null. */
export interface ReadinessLineView {
  productionWarehouseId: number;
  productionWarehouseCode: string;
  productionWarehouseName: string;
  itemId: number;
  itemCode: string;
  itemName: string;
  uomCode: string;
  requiredQty: number;
  stockQty: number;
  inTransitQty: number;
  pendingIssueQty: number;
  shortageQty: number;
  materialWarehouseQty: number;
  carryUnit: null;
  statusCode: ReadinessStatus;
}

export interface ReadinessWorkOrderView {
  workOrderId: number;
  workOrderNo: string;
  productionDate: string;
  arrivalDueDate: string;
  dueCode: DueCode;
  itemId: number;
  itemCode: string;
  itemName: string;
  orderQty: number;
  uomCode: string;
  statusCode: ReadinessStatus;
  lines: ReadinessLineView[];
}

const MAX_DAYS = 31;
const rank = (status: ReadinessStatus): number => READINESS_STATUSES.indexOf(status);
const worst = (statuses: ReadinessStatus[]): ReadinessStatus => READINESS_STATUSES[Math.min(...statuses.map(rank))];

/** W/O별 · 자재별 자재 준비(웹 W-02-12 · 사용자 결정 2026-12-21). */
@Injectable()
export class MaterialReadinessQueryService {
  constructor(private readonly prisma: PrismaService) {}

  async workOrders(query: ReadinessQuery): Promise<{ items: ReadinessWorkOrderView[]; page: PageMeta; statusCounts: StatusCounts }> {
    assertRange(query);
    const page = pageRequest(query);
    const { today, lines } = await this.linesOf(query);
    const byWorkOrder = new Map<bigint, ReadinessLine[]>();
    for (const line of lines) byWorkOrder.set(line.workOrderId, [...(byWorkOrder.get(line.workOrderId) ?? []), line]);
    const [workOrders, names] = await Promise.all([
      this.prisma.work_order.findMany({
        where: { work_order_id: { in: [...byWorkOrder.keys()] } },
        select: { work_order_id: true, item_id: true, order_qty: true, item: { select: { item_code: true, item_name: true } }, uom: { select: { uom_code: true } } },
      }),
      this.names(lines),
    ]);
    const itemId = query.itemId === undefined ? undefined : BigInt(query.itemId);
    const views = workOrders
      .filter((wo) => itemId === undefined || wo.item_id === itemId || (byWorkOrder.get(wo.work_order_id) ?? []).some((l) => l.itemId === itemId))
      .map((wo) => {
        const own = byWorkOrder.get(wo.work_order_id) as ReadinessLine[];
        const [first] = own;
        return {
          workOrderId: Number(wo.work_order_id),
          workOrderNo: first.workOrderNo,
          productionDate: first.productionDate,
          arrivalDueDate: first.arrivalDueDate,
          dueCode: dueOf(first.arrivalDueDate, today),
          itemId: Number(wo.item_id),
          itemCode: wo.item.item_code,
          itemName: wo.item.item_name,
          orderQty: wo.order_qty.toNumber(),
          uomCode: wo.uom.uom_code,
          statusCode: worst(own.map((l) => l.statusCode)),
          lines: own.map((l) => lineView(l, names)).sort((a, b) => rank(a.statusCode) - rank(b.statusCode) || a.itemCode.localeCompare(b.itemCode)),
        };
      })
      .sort((a, b) => a.productionDate.localeCompare(b.productionDate) || a.workOrderNo.localeCompare(b.workOrderNo));
    const statusCounts = countOf(views.map((v) => v.statusCode));
    const shown = views.filter((v) => query.statusCode === undefined || v.statusCode === query.statusCode);
    return { ...pagedResponse(shown.slice(page.skip, page.skip + page.take), shown.length, page), statusCounts };
  }

  /** 공장 전체로 배정한 뒤 생산일 기간 · W/O 번호(앞부분)로 좁힌다. */
  private async linesOf(query: ReadinessQuery): Promise<{ today: string; lines: ReadinessLine[] }> {
    const plantId = BigInt(query.plantId);
    const plant = await this.prisma.plant.findUnique({ where: { plant_id: plantId }, select: { timezone_code: true } });
    if (plant === null) throw new ContractException(HttpStatus.BAD_REQUEST, [field('plantId', ERROR_CODE.INVALID, '없는 공장입니다.')]);
    const today = localDate(new Date(), plant.timezone_code);
    const days = await weeklyWorkingDays(this.prisma, plantId, today);
    const warehouseId = query.productionWarehouseId === undefined ? undefined : BigInt(query.productionWarehouseId);
    const all = await readinessLines(this.prisma, { plantId, timezone: plant.timezone_code, days }, warehouseId);
    const lines = all.filter(
      (l) => l.productionDate >= query.productionDateFrom && l.productionDate <= query.productionDateTo && (query.workOrderNo === undefined || l.workOrderNo.startsWith(query.workOrderNo)),
    );
    return { today, lines };
  }

  private async names(lines: ReadinessLine[]): Promise<Names> {
    const [warehouses, items] = await Promise.all([
      this.prisma.warehouse.findMany({ where: { warehouse_id: { in: [...new Set(lines.map((l) => l.warehouseId))] } }, select: { warehouse_id: true, warehouse_code: true, warehouse_name: true } }),
      this.prisma.item.findMany({
        where: { item_id: { in: [...new Set(lines.map((l) => l.itemId))] } },
        select: { item_id: true, item_code: true, item_name: true, uom: { select: { uom_code: true } } },
      }),
    ]);
    return { warehouses: new Map(warehouses.map((w) => [w.warehouse_id, w])), items: new Map(items.map((i) => [i.item_id, i])) };
  }
}

interface Names {
  warehouses: Map<bigint, { warehouse_code: string; warehouse_name: string }>;
  items: Map<bigint, { item_code: string; item_name: string; uom: { uom_code: string } }>;
}

function lineView(line: ReadinessLine, names: Names): ReadinessLineView {
  const warehouse = names.warehouses.get(line.warehouseId) as { warehouse_code: string; warehouse_name: string };
  const item = names.items.get(line.itemId) as { item_code: string; item_name: string; uom: { uom_code: string } };
  const n = (qty: Prisma.Decimal): number => qty.toNumber();
  return {
    productionWarehouseId: Number(line.warehouseId),
    productionWarehouseCode: warehouse.warehouse_code,
    productionWarehouseName: warehouse.warehouse_name,
    itemId: Number(line.itemId),
    itemCode: item.item_code,
    itemName: item.item_name,
    uomCode: item.uom.uom_code,
    requiredQty: n(line.requiredQty),
    stockQty: n(line.stockQty),
    inTransitQty: n(line.inTransitQty),
    pendingIssueQty: n(line.pendingIssueQty),
    shortageQty: n(line.shortageQty),
    materialWarehouseQty: n(line.materialWarehouseQty),
    carryUnit: null,
    statusCode: line.statusCode,
  };
}

function dueOf(arrivalDueDate: string, today: string): DueCode {
  return arrivalDueDate < today ? 'OVERDUE' : arrivalDueDate === today ? 'TODAY' : 'LATER';
}

function countOf(statuses: ReadinessStatus[]): StatusCounts {
  const counts: StatusCounts = { SHORT: 0, INCOMING: 0, READY: 0 };
  for (const status of statuses) counts[status] += 1;
  return counts;
}

function assertRange(query: ReadinessQuery): void {
  const span = (Date.parse(`${query.productionDateTo}T00:00:00Z`) - Date.parse(`${query.productionDateFrom}T00:00:00Z`)) / 86_400_000;
  if (span < 0 || span >= MAX_DAYS) {
    throw new ContractException(HttpStatus.BAD_REQUEST, [
      field('productionDateTo', ERROR_CODE.RANGE, `생산일 기간은 시작일보다 뒤여야 하고 ${MAX_DAYS}일을 넘을 수 없습니다.`),
    ]);
  }
}
