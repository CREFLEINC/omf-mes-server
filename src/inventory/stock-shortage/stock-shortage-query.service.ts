import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { PagedResponse, pageRequest, pagedResponse } from '../../common/pagination';
import type { components } from '../../contracts/logistics';
import { PrismaService } from '../../prisma/prisma.service';

type Schemas = components['schemas'];

export interface StockShortageQuery {
  plantId: number;
  warehouseId?: number;
  locationId?: number;
  itemId?: number;
  lotId?: number;
  statusCode?: Schemas['StockShortageStatusCode'];
  page?: number;
  size?: number;
}

const INCLUDE = {
  lot: { select: { lot_no: true } },
  inventory_adjustment: { select: { inventory_adjustment_no: true } },
  stock_shortage: {
    include: {
      warehouse: { select: { warehouse_name: true } }, location: { select: { location_code: true, alias_name: true } },
      item: { select: { item_code: true, item_name: true } }, picking_order: { select: { picking_order_no: true } },
      worker: { select: { worker_no: true, worker_name: true } },
    },
  },
} satisfies Prisma.stock_shortage_lineInclude;

type Row = Prisma.stock_shortage_lineGetPayload<{ include: typeof INCLUDE }>;

/** 실재고 부족 기록 목록 — 관리웹이 조정하거나 취소할 것을 찾는다(W-01-07). */
@Injectable()
export class StockShortageQueryService {
  constructor(private readonly prisma: PrismaService) {}

  async list(query: StockShortageQuery): Promise<PagedResponse<Schemas['StockShortageLine']>> {
    const page = pageRequest({ page: query.page, size: query.size });
    const where: Prisma.stock_shortage_lineWhereInput = {
      lot_id: query.lotId, status_code: query.statusCode,
      stock_shortage: { warehouse: { plant_id: query.plantId }, warehouse_id: query.warehouseId, location_id: query.locationId, item_id: query.itemId },
    };
    const [rows, total] = await Promise.all([
      this.prisma.stock_shortage_line.findMany({ where, include: INCLUDE, orderBy: { stock_shortage_line_id: 'desc' }, skip: page.skip, take: page.take }),
      this.prisma.stock_shortage_line.count({ where }),
    ]);
    return pagedResponse(rows.map(view), total, page);
  }
}

function view(row: Row): Schemas['StockShortageLine'] {
  const head = row.stock_shortage;
  return {
    stockShortageLineId: Number(row.stock_shortage_line_id), stockShortageId: Number(row.stock_shortage_id),
    warehouseId: Number(head.warehouse_id), warehouseName: head.warehouse.warehouse_name,
    locationId: Number(head.location_id), locationCode: head.location.location_code, locationAliasName: head.location.alias_name,
    itemId: Number(head.item_id), itemCode: head.item.item_code, itemName: head.item.item_name,
    lotId: Number(row.lot_id), lotNo: row.lot.lot_no, qty: row.qty.toNumber(), uomId: Number(head.uom_id),
    reasonCode: head.reason_code as Schemas['StockShortageReasonCode'], statusCode: row.status_code as Schemas['StockShortageStatusCode'],
    pickingOrderNo: head.picking_order?.picking_order_no ?? null, workerNo: head.worker.worker_no, workerName: head.worker.worker_name,
    createdAt: head.created_at.toISOString(), releasedAt: row.released_at?.toISOString() ?? null,
    inventoryAdjustmentId: row.inventory_adjustment_id === null ? null : Number(row.inventory_adjustment_id),
    inventoryAdjustmentNo: row.inventory_adjustment?.inventory_adjustment_no ?? null,
  };
}
