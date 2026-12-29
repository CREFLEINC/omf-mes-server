import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { weeklyWorkingDays } from '../../app/policy/working-days';
import { ContractException, ERROR_CODE, field } from '../../common/errors';
import { PageMeta, pageRequest, pagedResponse } from '../../common/pagination';
import { workOrderDeadlines } from '../../core/material-issue/arrival-deadline';
import { pairKey } from '../../core/material-issue/planned-stock';
import { localDate } from '../../planning/production-plan/plan-window';
import { PrismaService } from '../../prisma/prisma.service';
import { returnPendingStock } from '../../production/material-return/return-pending-stock';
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
  lineLeftoverQty: number;
  stockQty: number;
  inTransitQty: number;
  pendingIssueQty: number;
  shortageQty: number;
  requestedNoStockQty: number;
  /** 반납 입고 대기 — 생산 창고 · 자재의 합이라 같은 자재 줄마다 같은 값이다. 부족에서 빼지 않는다(omf-all-around#539). */
  returnPendingQty: number;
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
  /** 2근무일 전 0시가 지난 뒤에 배포한 W/O(`arrivalDeadline`). */
  urgent: boolean;
  itemId: number;
  itemCode: string;
  itemName: string;
  orderQty: number;
  uomCode: string;
  statusCode: ReadinessStatus;
  lines: ReadinessLineView[];
}

/** 계약 `MaterialReadinessItem` — 생산 창고 · 자재 한 줄. 수량은 기간 안 W/O 의 합. */
export interface ReadinessItemView extends ReadinessLineView {
  arrivalDueDate: string | null;
  dueCode: DueCode | null;
  usages: {
    workOrderId: number;
    workOrderNo: string;
    productionDate: string;
    arrivalDueDate: string;
    itemCode: string;
    itemName: string;
    requiredQty: number;
    remainingQty: number;
  }[];
}

type WorkOrderRow = { work_order_id: bigint; item_id: bigint; order_qty: Prisma.Decimal; item: { item_code: string; item_name: string }; uom: { uom_code: string } };

const ZERO = new Prisma.Decimal(0);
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
    const [workOrders, names, deadlines] = await Promise.all([
      this.workOrdersOf(lines), this.names(lines), workOrderDeadlines(this.prisma, BigInt(query.plantId), [...byWorkOrder.keys()], new Date()),
    ]);
    const itemId = query.itemId === undefined ? undefined : BigInt(query.itemId);
    const views = [...workOrders.values()]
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
          urgent: deadlines.get(wo.work_order_id)?.urgent ?? false,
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
    const rows = shown.slice(page.skip, page.skip + page.take);
    await this.fillReturnPending(rows.flatMap((row) => row.lines));
    return { ...pagedResponse(rows, shown.length, page), statusCounts };
  }

  /** 같은 계산을 생산 창고 · 자재마다 묶는다. 나쁜 상태 · 이른 도착 기한 순. */
  async items(query: ReadinessQuery): Promise<{ items: ReadinessItemView[]; page: PageMeta; statusCounts: StatusCounts }> {
    assertRange(query);
    const page = pageRequest(query);
    const { today, lines } = await this.linesOf(query);
    const [workOrders, names] = await Promise.all([this.workOrdersOf(lines), this.names(lines)]);
    const itemId = query.itemId === undefined ? undefined : BigInt(query.itemId);
    const groups = new Map<string, ReadinessLine[]>();
    for (const line of lines) {
      if (itemId !== undefined && line.itemId !== itemId && workOrders.get(line.workOrderId)?.item_id !== itemId) continue;
      const key = `${line.warehouseId}:${line.itemId}`;
      groups.set(key, [...(groups.get(key) ?? []), line]);
    }
    const views = [...groups.values()]
      .map((group) => itemView(group, workOrders, names, today))
      .sort(
        (a, b) =>
          rank(a.statusCode) - rank(b.statusCode) ||
          (a.arrivalDueDate ?? '9999').localeCompare(b.arrivalDueDate ?? '9999') ||
          a.productionWarehouseCode.localeCompare(b.productionWarehouseCode) ||
          a.itemCode.localeCompare(b.itemCode),
      );
    const statusCounts = countOf(views.map((v) => v.statusCode));
    const shown = views.filter((v) => query.statusCode === undefined || v.statusCode === query.statusCode);
    const rows = shown.slice(page.skip, page.skip + page.take);
    await this.fillReturnPending(rows);
    return { ...pagedResponse(rows, shown.length, page), statusCounts };
  }

  /** 보낼 쪽의 줄에만 반납 입고 대기를 채운다 — 부족 계산이 끝난 뒤의 표시 값이다. */
  private async fillReturnPending(lines: ReadinessLineView[]): Promise<void> {
    const pending = await returnPendingStock(this.prisma, lines.map((l) => BigInt(l.productionWarehouseId)), lines.map((l) => BigInt(l.itemId)));
    for (const line of lines) line.returnPendingQty = pending.get(pairKey(BigInt(line.productionWarehouseId), BigInt(line.itemId)))?.toNumber() ?? 0;
  }

  private async workOrdersOf(lines: ReadinessLine[]): Promise<Map<bigint, WorkOrderRow>> {
    const rows = await this.prisma.work_order.findMany({
      where: { work_order_id: { in: [...new Set(lines.map((l) => l.workOrderId))] } },
      select: { work_order_id: true, item_id: true, order_qty: true, item: { select: { item_code: true, item_name: true } }, uom: { select: { uom_code: true } } },
    });
    return new Map(rows.map((row) => [row.work_order_id, row]));
  }

  /** 공장 전체로 배정한 뒤 생산일 기간 · W/O 번호(앞부분)로 좁힌다. */
  private async linesOf(query: ReadinessQuery): Promise<{ today: string; lines: ReadinessLine[] }> {
    const plantId = BigInt(query.plantId);
    const plant = await this.prisma.plant.findUnique({ where: { plant_id: plantId }, select: { timezone_code: true } });
    if (plant === null) throw new ContractException(HttpStatus.BAD_REQUEST, [field('plantId', ERROR_CODE.INVALID, '없는 공장입니다.')]);
    const today = localDate(new Date(), plant.timezone_code);
    const days = await weeklyWorkingDays(this.prisma, plantId, today);
    const warehouseId = query.productionWarehouseId === undefined ? undefined : BigInt(query.productionWarehouseId);
    const all = await readinessLines(this.prisma, { plantId, timezone: plant.timezone_code, days }, { productionWarehouseId: warehouseId });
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
    lineLeftoverQty: n(line.lineLeftoverQty),
    stockQty: n(line.stockQty),
    inTransitQty: n(line.inTransitQty),
    pendingIssueQty: n(line.pendingIssueQty),
    shortageQty: n(line.shortageQty),
    requestedNoStockQty: n(line.requestedNoStockQty),
    returnPendingQty: 0,
    materialWarehouseQty: n(line.materialStocks.reduce((total, stock) => total.plus(stock.qty), ZERO)),
    carryUnit: null,
    statusCode: line.statusCode,
  };
}

/** 줄은 배정 순(생산일 순)으로 온다. 같은 W/O 의 같은 자재 줄 여럿은 쓰임 하나로 더한다. */
function itemView(group: ReadinessLine[], workOrders: Map<bigint, WorkOrderRow>, names: Names, today: string): ReadinessItemView {
  const sum = (pick: (line: ReadinessLine) => Prisma.Decimal): Prisma.Decimal => group.reduce((total, line) => total.plus(pick(line)), ZERO);
  const total: ReadinessLine = {
    ...group[0],
    requiredQty: sum((l) => l.requiredQty),
    lineLeftoverQty: sum((l) => l.lineLeftoverQty),
    stockQty: sum((l) => l.stockQty),
    inTransitQty: sum((l) => l.inTransitQty),
    pendingIssueQty: sum((l) => l.pendingIssueQty),
    shortageQty: sum((l) => l.shortageQty),
    requestedNoStockQty: sum((l) => l.requestedNoStockQty),
    statusCode: worst(group.map((l) => l.statusCode)),
  };
  // 재고로 다 덮이지 않은 W/O 가운데 가장 이른 도착 기한 — 오는 중이어도 기한이 지났는지 보인다(client#2727).
  const [due = null] = group.filter((l) => l.statusCode !== 'READY').map((l) => l.arrivalDueDate).sort();
  const usages = new Map<bigint, ReadinessItemView['usages'][number]>();
  for (const line of group) {
    const product = workOrders.get(line.workOrderId) as WorkOrderRow;
    const usage = usages.get(line.workOrderId) ?? {
      workOrderId: Number(line.workOrderId),
      workOrderNo: line.workOrderNo,
      productionDate: line.productionDate,
      arrivalDueDate: line.arrivalDueDate,
      itemCode: product.item.item_code,
      itemName: product.item.item_name,
      requiredQty: 0,
      remainingQty: 0,
    };
    usage.requiredQty = new Prisma.Decimal(usage.requiredQty).plus(line.requiredQty).toNumber();
    usage.remainingQty = new Prisma.Decimal(usage.remainingQty).plus(line.shortageQty).toNumber();
    usages.set(line.workOrderId, usage);
  }
  return { ...lineView(total, names), arrivalDueDate: due, dueCode: due === null ? null : dueOf(due, today), usages: [...usages.values()] };
}

function dueOf(arrivalDueDate: string, today: string): DueCode {
  return arrivalDueDate < today ? 'OVERDUE' : arrivalDueDate === today ? 'TODAY' : 'LATER';
}

function countOf(statuses: ReadinessStatus[]): StatusCounts {
  const counts: StatusCounts = { SHORT: 0, INCOMING: 0, READY: 0 };
  for (const status of statuses) counts[status] += 1;
  return counts;
}

export function assertRange(query: Pick<ReadinessQuery, 'productionDateFrom' | 'productionDateTo'>): void {
  const span = (Date.parse(`${query.productionDateTo}T00:00:00Z`) - Date.parse(`${query.productionDateFrom}T00:00:00Z`)) / 86_400_000;
  if (span < 0 || span >= MAX_DAYS) {
    throw new ContractException(HttpStatus.BAD_REQUEST, [
      field('productionDateTo', ERROR_CODE.RANGE, `생산일 기간은 시작일보다 뒤여야 하고 ${MAX_DAYS}일을 넘을 수 없습니다.`),
    ]);
  }
}
