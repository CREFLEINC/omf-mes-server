import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE } from '../../common/errors';
import { PagedResponse, pagedResponse, pageRequest } from '../../common/pagination';
import { PrismaService } from '../../prisma/prisma.service';
import { DirectionEnd, DirectionScope, directionOf } from './transaction-line-direction';

export interface TransactionLineQuery {
  businessDateFrom: string;
  businessDateTo: string;
  itemId?: number;
  lotId?: number;
  plantId?: number;
  warehouseId?: number;
  locationId?: number;
  excludeLotRestructure?: boolean;
  sort?: 'occurredAt' | 'occurredAt,asc' | 'occurredAt,desc';
  page?: number;
  size?: number;
}

/**
 * LOT 재편 — 같은 위치에서 한 LOT 이 줄고 다른 LOT 이 그만큼 느는 거래라 품목 수량은 그대로다.
 * 품목의 들고 남을 보는 화면에는 잡음이어서 `excludeLotRestructure` 로 뺀다. 새 재편 거래 유형이 생기면 여기에 더한다.
 */
export const LOT_RESTRUCTURE_TYPES = ['LOT_SPLIT', 'LOT_MERGE', 'LOT_EXCHANGE'];

/** 한쪽 끝 — 계약 `InventoryTransactionLineEnd` 와 같은 모양으로 SQL 이 묶어 내린다. */
interface End {
  warehouseId: number;
  locationId: number;
  inventoryStatusCode: string;
  [field: string]: unknown;
}

interface Row {
  inventory_transaction_line_id: bigint;
  inventory_transaction_id: bigint;
  business_date: Date;
  line_no: number;
  transaction_no: string;
  transaction_type_code: string;
  source_document_type_code: string;
  source_document_id: bigint;
  status_code: string;
  occurred_at: Date;
  reversal_of_transaction_id: bigint | null;
  item_id: bigint;
  item_code: string;
  item_name: string;
  lot_id: bigint | null;
  lot_no: string | null;
  qty: Prisma.Decimal;
  uom_code: string;
  from_end: End | null;
  from_plant_id: bigint | null;
  to_end: End | null;
  to_plant_id: bigint | null;
}

/** 위치가 비면 그쪽은 없는 것이다 — 원장 CHECK 가 「둘 중 하나는 있다」를 위치로 본다. */
const endColumns = (side: 'from' | 'to', warehouse: string, location: string): Prisma.Sql => Prisma.raw(`
  CASE WHEN l.${side}_location_id IS NOT NULL THEN json_build_object(
    'warehouseId', l.${side}_warehouse_id, 'warehouseCode', ${warehouse}.warehouse_code, 'warehouseName', ${warehouse}.warehouse_name,
    'locationId', l.${side}_location_id, 'locationCode', ${location}.location_code, 'locationAliasName', ${location}.alias_name,
    'qualityStatusCode', l.${side}_quality_status_code, 'inventoryStatusCode', l.${side}_inventory_status_code,
    'qtyAfterTransaction', l.${side}_qty_after_transaction) END AS ${side}_end,
  ${warehouse}.plant_id AS ${side}_plant_id`);

const FROM = Prisma.sql`
  FROM inventory.inventory_transaction_line l
  JOIN inventory.inventory_transaction t
    ON t.inventory_transaction_id = l.inventory_transaction_id AND t.business_date = l.business_date
  LEFT JOIN mdm.warehouse fw ON fw.warehouse_id = l.from_warehouse_id
  LEFT JOIN mdm.warehouse tw ON tw.warehouse_id = l.to_warehouse_id`;

/**
 * 수불 줄 목록 — 원장을 줄 단위로 읽는다(재고 조회 화면 개선 · 사용자 승인 2026-12-26).
 * `GET /inventory/transactions` 는 거래만 내려, 수량을 보려면 화면이 거래마다 상세를 다시 불러야 했다.
 */
@Injectable()
export class TransactionLineListService {
  constructor(private readonly prisma: PrismaService) {}

  /** `terminalPlantId` — 단말은 보낸 공장과 상관없이 단말 공장의 창고를 거친 줄만 본다(재고 잔액과 같음 · 사용자 결정 2026-12-22). */
  async list(input: TransactionLineQuery, terminalPlantId?: bigint): Promise<PagedResponse<unknown>> {
    const query = terminalPlantId === undefined ? input : { ...input, plantId: Number(terminalPlantId) };
    if (query.itemId === undefined && query.lotId === undefined) {
      throw new ContractException(HttpStatus.BAD_REQUEST, ['itemId', 'lotId'].map((field) => ({
        scope: 'field', field, code: ERROR_CODE.REQUIRED, message: '품목이나 LOT 을 정해 조회합니다.',
      })));
    }
    const page = pageRequest(query);
    const where = conditions(query);
    // 같은 시각의 거래가 여럿이면 쪽을 넘길 때 줄이 겹치거나 빠진다 — 거래 id · 줄 번호로 끝까지 가른다.
    const direction = query.sort === 'occurredAt,asc' ? Prisma.raw('ASC') : Prisma.raw('DESC');
    const [rows, [{ total }]] = await Promise.all([
      this.prisma.$queryRaw<Row[]>`
        SELECT l.inventory_transaction_line_id, l.inventory_transaction_id, l.business_date, l.line_no,
               t.transaction_no, t.transaction_type_code, t.source_document_type_code, t.source_document_id, t.status_code,
               t.occurred_at, t.reversal_of_transaction_id,
               l.item_id, i.item_code, i.item_name, l.lot_id, lot.lot_no, l.qty, u.uom_code,
               ${endColumns('from', 'fw', 'fl')}, ${endColumns('to', 'tw', 'tl')}
          ${FROM}
          JOIN mdm.item i ON i.item_id = l.item_id
          JOIN mdm.uom u ON u.uom_id = l.uom_id
          LEFT JOIN trace.lot lot ON lot.lot_id = l.lot_id
          LEFT JOIN mdm.location fl ON fl.location_id = l.from_location_id
          LEFT JOIN mdm.location tl ON tl.location_id = l.to_location_id
         WHERE ${where}
         ORDER BY t.occurred_at ${direction}, l.inventory_transaction_id ${direction}, l.line_no
         LIMIT ${page.take} OFFSET ${page.skip}`,
      this.prisma.$queryRaw<{ total: bigint }[]>`SELECT COUNT(*) AS total ${FROM} WHERE ${where}`,
    ]);
    return pagedResponse(rows.map((row) => view(row, query)), Number(total), page);
  }
}

function conditions(query: TransactionLineQuery): Prisma.Sql {
  const and: Prisma.Sql[] = [
    // 줄과 거래가 같은 영업일로 나뉘어 있다 — 양쪽에 걸어야 거래 표도 파티션을 고른다.
    Prisma.sql`l.business_date BETWEEN ${query.businessDateFrom}::date AND ${query.businessDateTo}::date`,
    Prisma.sql`t.business_date BETWEEN ${query.businessDateFrom}::date AND ${query.businessDateTo}::date`,
  ];
  if (query.itemId !== undefined) and.push(Prisma.sql`l.item_id = ${BigInt(query.itemId)}`);
  if (query.lotId !== undefined) and.push(Prisma.sql`l.lot_id = ${BigInt(query.lotId)}`);
  // 창고에서 빠져나간 것도 그 창고의 수불이다 — 나간 쪽 · 들어온 쪽을 둘 다 본다.
  if (query.plantId !== undefined) {
    and.push(Prisma.sql`(fw.plant_id = ${BigInt(query.plantId)} OR tw.plant_id = ${BigInt(query.plantId)})`);
  }
  if (query.warehouseId !== undefined) {
    and.push(Prisma.sql`(l.from_warehouse_id = ${BigInt(query.warehouseId)} OR l.to_warehouse_id = ${BigInt(query.warehouseId)})`);
  }
  if (query.locationId !== undefined) {
    and.push(Prisma.sql`(l.from_location_id = ${BigInt(query.locationId)} OR l.to_location_id = ${BigInt(query.locationId)})`);
  }
  if (query.excludeLotRestructure === true) {
    and.push(Prisma.sql`t.transaction_type_code NOT IN (${Prisma.join(LOT_RESTRUCTURE_TYPES)})`);
  }
  return Prisma.join(and, ' AND ');
}

function view(row: Row, scope: DirectionScope): Record<string, unknown> {
  const at = (end: End | null, plantId: bigint | null): DirectionEnd | null =>
    end === null ? null : { warehouseId: end.warehouseId, locationId: end.locationId, plantId: Number(plantId), inventoryStatusCode: end.inventoryStatusCode };
  return {
    inventoryTransactionLineId: Number(row.inventory_transaction_line_id),
    inventoryTransactionId: Number(row.inventory_transaction_id),
    businessDate: row.business_date.toISOString().slice(0, 10),
    lineNo: row.line_no,
    transactionNo: row.transaction_no,
    transactionTypeCode: row.transaction_type_code,
    sourceDocumentTypeCode: row.source_document_type_code,
    sourceDocumentId: Number(row.source_document_id),
    statusCode: row.status_code,
    occurredAt: row.occurred_at.toISOString(),
    reversalOfTransactionId: row.reversal_of_transaction_id === null ? null : Number(row.reversal_of_transaction_id),
    directionCode: directionOf(at(row.from_end, row.from_plant_id), at(row.to_end, row.to_plant_id), scope),
    itemId: Number(row.item_id),
    itemCode: row.item_code,
    itemName: row.item_name,
    lotId: row.lot_id === null ? null : Number(row.lot_id),
    lotNo: row.lot_no,
    qty: Number(row.qty),
    uomCode: row.uom_code,
    from: row.from_end,
    to: row.to_end,
  };
}
