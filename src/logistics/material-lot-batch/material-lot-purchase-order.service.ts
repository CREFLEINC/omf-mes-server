import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { toDateString } from '../../common/master';
import { pageRequest, type PageMeta } from '../../common/pagination';
import { loadStockUomTable } from '../../core/bom/stock-uom';
import { planMaterialLotCombosWithin } from '../../core/lot';
import { PrismaService } from '../../prisma/prisma.service';
import { ShortageView, shortageView } from '../material-readiness/item-shortage';
import { shortagesAfterReceived } from '../putaway-direct/received-not-stocked';
import { lastIssuedAtSql, materialLotDefaultsView, type MaterialLotPairView } from './material-lot-pair.service';
import { MaterialLotTabService } from './material-lot-tab.service';
import { labelPrintedAtSql } from './material-lot-view';
import { lineInWarehouseSql, lineInWarehouseWhere, terminalWarehouseCode } from './terminal-warehouse-line';

export interface MaterialLotPurchaseOrderQuery {
  plantId: number;
  supplierId?: number;
  q?: string;
  expectedReceiptDateFrom?: string;
  expectedReceiptDateTo?: string;
  page?: number;
  size?: number;
}

type LineCounts = Pick<MaterialLotPairView, 'unprintedCount' | 'creatableCount' | 'printedCount'>;

interface LineLots extends LineCounts {
  /** 아직 라벨을 뽑지 않은 수량 = 미출력 LOT 의 합 + 만들 수 있는 LOT 의 합. */
  printableQty: number;
}

/** 계약 `MaterialLotPurchaseOrder` — POP P/O 표 한 줄. 수는 남은 라인 값의 합. */
export interface MaterialLotPurchaseOrderView extends LineCounts {
  purchaseOrderId: number;
  purchaseOrderNo: string;
  erpPurchaseOrderNo: string | null;
  supplier: MaterialLotPairView['supplier'];
  orderDate: string;
  expectedReceiptDate: string | null;
  lineCount: number;
}

/** 계약 `MaterialLotPurchaseOrderLine` — POP 발주 품목 표 한 줄. */
export interface MaterialLotPurchaseOrderLineView
  extends LineLots, ShortageView, Pick<MaterialLotPairView, 'item' | 'defaultsStatus' | 'lotDefaults' | 'inspectionRequired' | 'lastIssuedAt'> {
  purchaseOrderLineId: number;
  lineNo: number;
  uomCode: string;
  orderedQty: number;
  receivedQty: number;
  remainingQty: number;
}

interface OpenLineRow {
  purchase_order_id: bigint;
  purchase_order_line_id: bigint;
}

interface LotCountRow {
  purchase_order_line_id: bigint;
  unprinted: number;
  unprinted_qty: Prisma.Decimal;
  printed: number;
}

const CLOSED_ORDER = ['CLOSED', 'CANCELLED'];
// 발주 목록 openOnly=true 와 같은 기준 — 헤더가 끝나지 않았고 라인이 취소 안 됐고 덜 받았다.
const OPEN_LINE = Prisma.sql`po.status_code NOT IN (${Prisma.join(CLOSED_ORDER)}) AND pol.cancelled_at IS NULL AND pol.received_qty < pol.ordered_qty`;

/**
 * POP P-01-01 「공급사 → P/O → 발주 품목 체크 → 출력」(사용자 2026-11-30). 미출력·출력됨은 라인 몫 자동 LOT 으로,
 * 만들 수 있는 수는 조합 몫 계산(`planMaterialLotCombosWithin`)이 그 라인에 떨어뜨린 LOT 수로 센다. 만들지 않는다.
 */
@Injectable()
export class MaterialLotPurchaseOrderService {
  constructor(private readonly prisma: PrismaService, private readonly tabs: MaterialLotTabService) {}

  /**
   * 할 일 있는 P/O 먼저 → 납기(없으면 뒤) → 공급사 코드 → 발주번호. 할 일은 공장 전체를 세어야 알므로 다 센 뒤 쪽을 나눈다.
   * `terminalWarehouseId` 를 주면 라인·수·정렬·품목 찾기 모두 그 창고 라인만 본다.
   */
  async purchaseOrders(
    query: MaterialLotPurchaseOrderQuery, terminalWarehouseId: bigint | null = null,
  ): Promise<{ items: MaterialLotPurchaseOrderView[]; page: PageMeta }> {
    const page = pageRequest(query);
    const needle = query.q?.trim() ? `%${query.q.trim()}%` : null;
    const inWarehouse = lineInWarehouseSql(await terminalWarehouseCode(this.prisma, terminalWarehouseId));
    const lines = await this.prisma.$queryRaw<OpenLineRow[]>`
      SELECT pol.purchase_order_id, pol.purchase_order_line_id
        FROM logistics.purchase_order_line pol
        JOIN logistics.purchase_order po ON po.purchase_order_id = pol.purchase_order_id
       WHERE po.plant_id = ${query.plantId} AND ${OPEN_LINE} ${inWarehouse}
             ${query.supplierId === undefined ? Prisma.empty : Prisma.sql`AND po.supplier_id = ${query.supplierId}`}
             ${query.expectedReceiptDateFrom === undefined ? Prisma.empty : Prisma.sql`AND po.expected_receipt_date >= ${query.expectedReceiptDateFrom}::date`}
             ${query.expectedReceiptDateTo === undefined ? Prisma.empty : Prisma.sql`AND po.expected_receipt_date <= ${query.expectedReceiptDateTo}::date`}
             ${needle === null ? Prisma.empty : Prisma.sql`AND (po.purchase_order_no ILIKE ${needle} OR po.erp_purchase_order_no ILIKE ${needle}
               OR EXISTS (SELECT 1 FROM mdm.partner p WHERE p.partner_id = po.supplier_id
                           AND (p.partner_code ILIKE ${needle} OR p.partner_name ILIKE ${needle}))
               OR EXISTS (SELECT 1 FROM logistics.purchase_order_line pol JOIN mdm.item i ON i.item_id = pol.item_id
                           WHERE pol.purchase_order_id = po.purchase_order_id AND ${OPEN_LINE} ${inWarehouse}
                             AND (i.item_code ILIKE ${needle} OR i.item_name ILIKE ${needle})))`}`;
    const businessDate = await this.tabs.plantToday(query.plantId);
    const [counts, orders] = await Promise.all([
      this.lineCounts(query.plantId, businessDate, lines.map((row) => row.purchase_order_line_id), query.supplierId),
      this.prisma.purchase_order.findMany({
        where: { purchase_order_id: { in: [...new Set(lines.map((row) => row.purchase_order_id))] } },
        select: { purchase_order_id: true, purchase_order_no: true, erp_purchase_order_no: true, order_date: true, expected_receipt_date: true,
          partner: { select: { partner_id: true, partner_code: true, partner_name: true } } },
      }),
    ]);
    const sums = new Map<bigint, LineCounts & { lineCount: number }>();
    for (const line of lines) {
      const sum = sums.get(line.purchase_order_id) ?? { lineCount: 0, unprintedCount: 0, creatableCount: 0, printedCount: 0 };
      const count = counts.get(line.purchase_order_line_id) as LineCounts;
      sum.lineCount += 1;
      sum.unprintedCount += count.unprintedCount;
      sum.creatableCount += count.creatableCount;
      sum.printedCount += count.printedCount;
      sums.set(line.purchase_order_id, sum);
    }
    const views = orders.map((order): MaterialLotPurchaseOrderView => {
      const sum = sums.get(order.purchase_order_id);
      if (sum === undefined) throw new Error('P/O 의 남은 라인이 없다');
      return {
        purchaseOrderId: Number(order.purchase_order_id),
        purchaseOrderNo: order.purchase_order_no,
        erpPurchaseOrderNo: order.erp_purchase_order_no,
        supplier: { supplierId: Number(order.partner.partner_id), code: order.partner.partner_code, name: order.partner.partner_name },
        orderDate: toDateString(order.order_date) as string,
        expectedReceiptDate: toDateString(order.expected_receipt_date),
        ...sum,
      };
    });
    views.sort((a, b) => Number(!busy(a)) - Number(!busy(b))
      || compare(a.expectedReceiptDate ?? '9999-12-31', b.expectedReceiptDate ?? '9999-12-31')
      || compare(a.supplier.code, b.supplier.code)
      || compare(a.purchaseOrderNo, b.purchaseOrderNo));
    return { items: views.slice(page.skip, page.skip + page.take), page: { page: page.page, size: page.size, total: views.length } };
  }

  /** 그 P/O 의 남은 라인 전부(라인 번호 순) — 헤더가 끝났으면 빈 목록. `terminalWarehouseId` 를 주면 그 창고 라인만. */
  async purchaseOrderLines(
    query: { plantId: number; purchaseOrderId: number }, terminalWarehouseId: bigint | null = null,
  ): Promise<{ items: MaterialLotPurchaseOrderLineView[] }> {
    const warehouseCode = await terminalWarehouseCode(this.prisma, terminalWarehouseId);
    const order = await this.prisma.purchase_order.findFirst({
      where: { purchase_order_id: query.purchaseOrderId, plant_id: query.plantId },
      select: { supplier_id: true, status_code: true, purchase_order_line: {
        where: { cancelled_at: null, ...lineInWarehouseWhere(warehouseCode) }, orderBy: { line_no: 'asc' },
        select: { purchase_order_line_id: true, line_no: true, ordered_qty: true, received_qty: true, uom: { select: { uom_code: true } },
          item: { select: { item_id: true, item_code: true, item_name: true, erp_spec: true, inspection_required: true, default_lot_storage_uom_id: true,
            default_production_lot_size: true, default_package_count: true, default_package_uom_id: true,
            uom: { select: { uom_code: true } }, default_package_uom: { select: { uom_code: true } } } } },
      } },
    });
    if (order === null) throw new NotFoundException('이 공장에 없는 P/O 입니다');
    const lines = CLOSED_ORDER.includes(order.status_code) ? []
      : order.purchase_order_line.filter((line) => line.received_qty.lessThan(line.ordered_qty));
    if (lines.length === 0) return { items: [] };
    const itemIds = lines.map((line) => line.item.item_id);
    const businessDate = await this.tabs.plantToday(query.plantId);
    const [counts, table, shortages, issued] = await Promise.all([
      this.lineCounts(query.plantId, businessDate, lines.map((line) => line.purchase_order_line_id), Number(order.supplier_id)),
      loadStockUomTable(this.prisma, itemIds, businessDate),
      shortagesAfterReceived(this.prisma, BigInt(query.plantId), itemIds),
      this.prisma.$queryRaw<{ item_id: bigint; last_issued_at: Date | null }[]>`
        SELECT i.item_id, ${lastIssuedAtSql(query.plantId, Prisma.sql`${order.supplier_id}`, Prisma.sql`i.item_id`)} AS last_issued_at
          FROM mdm.item i WHERE i.item_id IN (${Prisma.join(itemIds)})`,
    ]);
    const lastIssuedOf = new Map(issued.map((row) => [row.item_id, row.last_issued_at]));
    return {
      items: lines.map((line) => ({
        purchaseOrderLineId: Number(line.purchase_order_line_id),
        lineNo: line.line_no,
        item: { itemId: Number(line.item.item_id), code: line.item.item_code, name: line.item.item_name, spec: line.item.erp_spec, baseUomCode: line.item.uom.uom_code },
        uomCode: line.uom.uom_code,
        orderedQty: line.ordered_qty.toNumber(),
        receivedQty: line.received_qty.toNumber(),
        remainingQty: line.ordered_qty.minus(line.received_qty).toNumber(),
        ...(counts.get(line.purchase_order_line_id) as LineLots),
        ...materialLotDefaultsView(line.item, table),
        inspectionRequired: line.item.inspection_required,
        ...shortageView(shortages.get(line.item.item_id)),
        lastIssuedAt: lastIssuedOf.get(line.item.item_id) ?? null,
      })),
    };
  }

  /** 라인마다 미출력·출력됨(그 라인 몫 대기 자동 LOT) · 만들 수 있는 수와 그 수량(몫 계산 — 공급사를 주면 그 공급사 조합만 계산 · 기본값 없는 품목은 라인에 하나). */
  private async lineCounts(plantId: number, businessDate: string, lineIds: bigint[], supplierId?: number): Promise<Map<bigint, LineLots>> {
    if (lineIds.length === 0) return new Map();
    const [lots, plans] = await Promise.all([
      this.prisma.$queryRaw<LotCountRow[]>`
        SELECT p.purchase_order_line_id,
               count(*) FILTER (WHERE d.printed_at IS NULL)::int AS unprinted, count(*) FILTER (WHERE d.printed_at IS NOT NULL)::int AS printed,
               coalesce(sum(l.initial_qty) FILTER (WHERE d.printed_at IS NULL), 0) AS unprinted_qty
          FROM trace.material_lot_po_plan p
          JOIN trace.lot l ON l.lot_id = p.lot_id
          CROSS JOIN LATERAL (SELECT ${labelPrintedAtSql(Prisma.raw('l.lot_id'))} AS printed_at) d
         WHERE l.plant_id = ${plantId} AND l.lifecycle_status_code = 'WAITING' AND p.purchase_order_line_id IN (${Prisma.join(lineIds)})
         GROUP BY 1`,
      planMaterialLotCombosWithin(this.prisma, { plantId, businessDate, supplierId }),
    ]);
    const counts = new Map(lineIds.map((id) => [id, { unprintedCount: 0, creatableCount: 0, printedCount: 0, printableQty: new Prisma.Decimal(0) }]));
    for (const row of lots) {
      const count = counts.get(row.purchase_order_line_id);
      if (count === undefined) continue;
      count.unprintedCount = row.unprinted;
      count.printedCount = row.printed;
      count.printableQty = row.unprinted_qty;
    }
    for (const plan of plans.values()) {
      for (const lot of plan.lots) {
        const count = counts.get(lot.purchaseOrderLineId);
        if (count === undefined) continue;
        count.creatableCount += 1;
        count.printableQty = count.printableQty.plus(lot.qty);
      }
    }
    return new Map([...counts].map(([id, count]) => [id, { ...count, printableQty: count.printableQty.toNumber() }]));
  }
}

function busy(view: LineCounts): boolean {
  return view.unprintedCount + view.creatableCount > 0;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
