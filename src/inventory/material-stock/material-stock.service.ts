import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE } from '../../common/errors';
import { loadStockUomTable, toStockUom } from '../../core/bom';
import { CLOSED_ORDER_STATUSES, openLineWhere } from '../../logistics/purchase-order/purchase-order-receipt';
import { localDate } from '../../planning/production-plan/plan-window';
import { PrismaService } from '../../prisma/prisma.service';
import { itemStockQuery } from '../balance/balance-query';
import { MaterialNeed, NO_REQUIREMENT, Requirement, materialNeeds, requirementOf } from './material-need';
import { MaterialStockListing, MaterialStockResponse, MaterialStockView, listed, statusOf } from './material-stock-list';

/** 화면 「자재 재고 관리」(W-01-07)의 자재 범위와 같다. */
const MATERIAL_ITEM_TYPES = ['RAW_MATERIAL', 'SUBSIDIARY_MATERIAL', 'SEMI_FINISHED'];
const ZERO = new Prisma.Decimal(0);

export interface MaterialStockQuery extends MaterialStockListing {
  plantId: number;
  warehouseId?: number;
  finishedItemId?: number;
  productionQty?: number;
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
 * 여기는 «자재»에서 출발해 재고를 붙인다. 완제품을 주면 자재는 그 완제품을 끝까지 펼친 것이고 필요량 · 부족 · 생산 가능 대수가 붙는다.
 */
@Injectable()
export class MaterialStockService {
  constructor(private readonly prisma: PrismaService) {}

  async list(query: MaterialStockQuery): Promise<MaterialStockResponse> {
    const plantId = BigInt(query.plantId);
    const plant = await this.prisma.plant.findUnique({ where: { plant_id: plantId }, select: { timezone_code: true } });
    if (plant === null) throw invalid('plantId', '없는 공장입니다.');
    const today = localDate(new Date(), plant.timezone_code);
    const stockQuery = itemStockQuery({ plantId, warehouseId: query.warehouseId });
    const stockRows = await this.prisma.$queryRawUnsafe<StockRow[]>(stockQuery.sql, ...stockQuery.params);
    const stock = new Map(stockRows.map((row) => [row.item_id, row]));
    const needs = query.finishedItemId === undefined ? null : await this.needs(plantId, query.finishedItemId, query.productionQty ?? 1, today);
    const [items, openPurchase] = await Promise.all([
      needs === null ? this.materials(plantId, [...stock.keys()]) : this.items(Prisma.sql`i.item_id = ANY(${[...needs.keys()]}::bigint[])`),
      this.openPurchase(plantId, today),
    ]);

    const available = (itemId: bigint): Prisma.Decimal => stock.get(itemId)?.available_qty ?? ZERO;
    const requirement = (need: MaterialNeed | undefined, itemId: bigint): Requirement =>
      need === undefined ? NO_REQUIREMENT : requirementOf(need, available(itemId), need.regrindItemId === null ? null : available(need.regrindItemId));
    const rows = items.map((item) =>
      view(item, stock.get(item.item_id), openPurchase.get(item.item_id), requirement(needs?.get(item.item_id), item.item_id)),
    );
    return listed(rows, query, needs !== null);
  }

  private async needs(plantId: bigint, finishedItemId: number, productionQty: number, today: string): Promise<Map<bigint, MaterialNeed>> {
    const needs = await materialNeeds(this.prisma, {
      plantId, finishedItemId: BigInt(finishedItemId), productionQty: new Prisma.Decimal(productionQty), today,
    });
    if (needs === null) throw invalid('finishedItemId', '이 공장에 기본 BOM 이 없는 품목입니다.');
    return needs;
  }

  /** 그 공장 기본 BOM 의 구성 자재와, 잔액 행이 있는 품목 — 재고가 있다가 0 이 된 자재도 잔액 행은 남는다. */
  private materials(plantId: bigint, stockedItemIds: bigint[]): Promise<ItemRow[]> {
    return this.items(Prisma.sql`
      i.item_type_code = ANY(${MATERIAL_ITEM_TYPES}::text[])
      AND (i.item_id = ANY(${stockedItemIds}::bigint[])
           OR i.item_id IN (SELECT c.component_item_id
                              FROM planning.bom b
                              JOIN planning.bom_component c ON c.bom_id = b.bom_id
                             WHERE b.plant_id = ${plantId} AND b.is_default))`);
  }

  private items(where: Prisma.Sql): Promise<ItemRow[]> {
    return this.prisma.$queryRaw<ItemRow[]>`
      SELECT i.item_id, i.item_code, i.item_name, i.erp_spec, i.item_type_code, i.base_uom_id, u.uom_code
        FROM mdm.item i
        JOIN mdm.uom u ON u.uom_id = i.base_uom_id
       WHERE ${where}`;
  }

  /**
   * 품목별 입고 예정 — 발주 라인 목록의 「남은 라인」과 같은 조건이라 화면 상세(그 목록)의 합과 어긋나지 않는다.
   * 발주 단위를 재고 단위로 바꿀 수 없는 라인이 하나라도 있으면 그 품목은 `null` 이다 — kg 과 EA 를 더한 숫자는 뜻이 없다.
   */
  private async openPurchase(plantId: bigint, today: string): Promise<Map<bigint, Prisma.Decimal | null>> {
    const lines = await this.prisma.purchase_order_line.findMany({
      where: { ...openLineWhere(this.prisma), purchase_order: { is: { plant_id: plantId, status_code: { notIn: CLOSED_ORDER_STATUSES } } } },
      select: { item_id: true, uom_id: true, ordered_qty: true, received_qty: true },
    });
    const table = await loadStockUomTable(this.prisma, lines.map((line) => line.item_id), today);
    const open = new Map<bigint, Prisma.Decimal | null>();
    for (const line of lines) {
      const before = open.get(line.item_id);
      const qty = toStockUom(table, line.item_id, line.uom_id, line.ordered_qty.minus(line.received_qty)).stockQty;
      open.set(line.item_id, before === null || qty === null ? null : (before ?? ZERO).plus(qty));
    }
    return open;
  }
}

function invalid(field: string, message: string): ContractException {
  return new ContractException(HttpStatus.BAD_REQUEST, [{ scope: 'field', field, code: ERROR_CODE.INVALID, message }]);
}

function view(
  item: ItemRow,
  stock: StockRow | undefined,
  openPurchase: Prisma.Decimal | null | undefined,
  requirement: Requirement,
): MaterialStockView {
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
    openPurchaseQty: openPurchase === undefined ? 0 : (openPurchase?.toNumber() ?? null),
    lastTransactionAt: stock?.last_transaction_at?.toISOString() ?? null,
    ...requirement,
  };
  return { ...row, status: statusOf(row) };
}
