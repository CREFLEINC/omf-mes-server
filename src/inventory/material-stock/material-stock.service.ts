import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE } from '../../common/errors';
import { PageMeta, pageRequest } from '../../common/pagination';
import { PrismaService } from '../../prisma/prisma.service';
import { itemStockQuery } from '../balance/balance-query';
import { MaterialStockStatus, MaterialStockView, byCode, matchesText, statusOf } from './material-stock-list';

/** 화면 「자재 재고 관리」(W-01-07)의 자재 범위와 같다. */
const MATERIAL_ITEM_TYPES = ['RAW_MATERIAL', 'SUBSIDIARY_MATERIAL', 'SEMI_FINISHED'];

export interface MaterialStockQuery {
  plantId: number;
  warehouseId?: number;
  q?: string;
  status?: MaterialStockStatus;
  page?: number;
  size?: number;
}

export interface MaterialStockResponse {
  items: MaterialStockView[];
  page: PageMeta;
  counts: { all: number; none: number; short: number; enough: number };
  producibleQty: number | null;
}

interface StockRow {
  item_id: bigint;
  on_hand_qty: Prisma.Decimal;
  reserved_qty: Prisma.Decimal;
  picked_qty: Prisma.Decimal;
  blocked_qty: Prisma.Decimal;
  available_qty: Prisma.Decimal;
  in_transit_qty: Prisma.Decimal;
  last_transaction_at: Date | null;
}

interface ItemRow {
  item_id: bigint;
  item_code: string;
  item_name: string;
  erp_spec: string | null;
  item_type_code: string;
  base_uom_id: bigint;
  uom_code: string;
}

/**
 * 자재별 재고 목록(W-01-07 · 고객사 구매·자재팀 요청 2026-12-25). 잔액 조회는 잔액 행에서 출발해 재고가 한 번도 없던 자재를 내지 않는다 —
 * 여기는 «자재»에서 출발해 재고를 붙인다. 검색·상태·정렬은 다 붙인 뒤에 한다: 상태별 건수가 검색만 따르고 상태 조건은 따르지 않아야 한다.
 */
@Injectable()
export class MaterialStockService {
  constructor(private readonly prisma: PrismaService) {}

  async list(query: MaterialStockQuery): Promise<MaterialStockResponse> {
    const plantId = BigInt(query.plantId);
    const plant = await this.prisma.plant.findUnique({ where: { plant_id: plantId }, select: { plant_id: true } });
    if (plant === null) {
      throw new ContractException(HttpStatus.BAD_REQUEST, [
        { scope: 'field', field: 'plantId', code: ERROR_CODE.INVALID, message: '없는 공장입니다.' },
      ]);
    }
    const stockQuery = itemStockQuery({ plantId, warehouseId: query.warehouseId });
    const stockRows = await this.prisma.$queryRawUnsafe<StockRow[]>(stockQuery.sql, ...stockQuery.params);
    const stock = new Map(stockRows.map((row) => [row.item_id, row]));
    const items = await this.materials(plantId, [...stock.keys()]);

    const searched = items.map((item) => view(item, stock.get(item.item_id))).filter((row) => matchesText(row, query.q));
    const count = (status: MaterialStockStatus): number => searched.filter((row) => row.status === status).length;
    const listed = (query.status === undefined ? searched : searched.filter((row) => row.status === query.status)).sort(byCode);
    const page = pageRequest(query);
    return {
      items: listed.slice(page.skip, page.skip + page.take),
      page: { page: page.page, size: page.size, total: listed.length },
      counts: { all: searched.length, none: count('NONE'), short: count('SHORT'), enough: count('ENOUGH') },
      producibleQty: null,
    };
  }

  /** 그 공장 기본 BOM 의 구성 자재와, 잔액 행이 있는 품목 — 재고가 있다가 0 이 된 자재도 잔액 행은 남는다. */
  private materials(plantId: bigint, stockedItemIds: bigint[]): Promise<ItemRow[]> {
    return this.prisma.$queryRaw<ItemRow[]>`
      SELECT i.item_id, i.item_code, i.item_name, i.erp_spec, i.item_type_code, i.base_uom_id, u.uom_code
        FROM mdm.item i
        JOIN mdm.uom u ON u.uom_id = i.base_uom_id
       WHERE i.item_type_code = ANY(${MATERIAL_ITEM_TYPES}::text[])
         AND (i.item_id = ANY(${stockedItemIds}::bigint[])
              OR i.item_id IN (SELECT c.component_item_id
                                 FROM planning.bom b
                                 JOIN planning.bom_component c ON c.bom_id = b.bom_id
                                WHERE b.plant_id = ${plantId} AND b.is_default))`;
  }
}

function view(item: ItemRow, stock: StockRow | undefined): MaterialStockView {
  const row = {
    itemId: Number(item.item_id),
    itemCode: item.item_code,
    itemName: item.item_name,
    itemSpec: item.erp_spec,
    itemTypeCode: item.item_type_code,
    uomId: Number(item.base_uom_id),
    uomCode: item.uom_code,
    onHandQty: Number(stock?.on_hand_qty ?? 0),
    availableQty: Number(stock?.available_qty ?? 0),
    reservedQty: Number(stock?.reserved_qty ?? 0),
    pickedQty: Number(stock?.picked_qty ?? 0),
    blockedQty: Number(stock?.blocked_qty ?? 0),
    inTransitQty: Number(stock?.in_transit_qty ?? 0),
    openPurchaseQty: null,
    lastTransactionAt: stock?.last_transaction_at?.toISOString() ?? null,
    unitRequiredQty: null,
    requiredQty: null,
    regrindQty: null,
    shortageQty: null,
    producibleQty: null,
  };
  return { ...row, status: statusOf(row) };
}
