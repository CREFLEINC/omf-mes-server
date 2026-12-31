import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, field } from '../../common/errors';
import { PagedResponse, pagedResponse, pageRequest } from '../../common/pagination';
import { PrismaService } from '../../prisma/prisma.service';
import { GROUP_KEYS, InOutDirection, inOutLines } from './warehouse-in-out.sql';

export interface InOutScope {
  warehouseId: number;
  directionCode: InOutDirection;
}

export interface InOutQuery extends InOutScope {
  dateFrom: string;
  dateTo: string;
  itemQuery?: string;
  page?: number;
  size?: number;
}

interface Row {
  inventory_transaction_line_id: bigint;
  occurred_at: Date;
  transaction_type_code: string;
  document_no: string;
  document_count: bigint;
  item_id: bigint;
  item_code: string;
  item_name: string;
  erp_spec: string | null;
  qty: Prisma.Decimal;
  uom_code: string;
  lot_count: bigint;
  counterpart_type_code: string;
  counterpart_warehouse_id: bigint | null;
  counterpart_warehouse_code: string | null;
  cancelled: boolean;
}

interface LotRow {
  inventory_transaction_line_id: bigint;
  document_no: string;
  lot_id: bigint | null;
  lot_no: string | null;
  qty: Prisma.Decimal;
  uom_code: string;
  location_id: bigint;
  location_code: string;
  location_name: string;
  alias_name: string | null;
}

const MAX_DAYS = 31;
const DAY_MS = 86_400_000;
const GROUP = Prisma.raw(GROUP_KEYS.map((key) => `e.${key}`).join(', '));

/** 창고 입출고 내역(PDA 재고 조회 · omf-mes-client#3393 · 사용자 승인 2026-12-31). */
@Injectable()
export class WarehouseInOutService {
  constructor(private readonly prisma: PrismaService) {}

  async list(query: InOutQuery, plantId: bigint): Promise<PagedResponse<unknown>> {
    const days = (Date.parse(query.dateTo) - Date.parse(query.dateFrom)) / DAY_MS + 1;
    if (days < 1 || days > MAX_DAYS) {
      throw new ContractException(HttpStatus.BAD_REQUEST, [
        field('dateTo', ERROR_CODE.RANGE, '기간은 시작일부터 최대 31일까지 고를 수 있습니다.'),
      ]);
    }
    const page = pageRequest(query);
    const { timezone_code: timezone } = await this.prisma.plant.findUniqueOrThrow({ where: { plant_id: plantId }, select: { timezone_code: true } });
    const when = Prisma.sql`t.occurred_at >= (${query.dateFrom}::date)::timestamp AT TIME ZONE ${timezone}
      AND t.occurred_at < (${query.dateTo}::date + 1)::timestamp AT TIME ZONE ${timezone}`;
    const needle = query.itemQuery?.trim() ? `%${query.itemQuery.trim()}%` : null;
    const item = needle === null ? Prisma.sql`TRUE`
      : Prisma.sql`EXISTS (SELECT 1 FROM mdm.item i WHERE i.item_id = e.item_id AND (i.item_code ILIKE ${needle} OR i.item_name ILIKE ${needle}))`;
    // 원장을 훑는 일이 거의 전부라 목록과 건수를 한 번에 낸다. 쪽이 비어도 건수 한 줄은 온다.
    const rows = await this.prisma.$queryRaw<(Partial<Row> & { total: bigint })[]>`
      WITH grouped AS MATERIALIZED (
        SELECT ${GROUP}, MIN(e.inventory_transaction_line_id) AS inventory_transaction_line_id, MIN(e.document_no) AS document_no,
               COUNT(DISTINCT e.source_document_id) AS document_count, SUM(e.qty) AS qty, COUNT(DISTINCT e.lot_id) AS lot_count
          FROM (${inOutLines(query.warehouseId, query.directionCode, when)}) e
         WHERE ${item}
         GROUP BY ${GROUP}
      ), page AS (
        SELECT * FROM grouped ORDER BY occurred_at DESC, inventory_transaction_line_id DESC LIMIT ${page.take} OFFSET ${page.skip}
      )
      SELECT c.total, p.*, i.item_code, i.item_name, i.erp_spec, u.uom_code, w.warehouse_code AS counterpart_warehouse_code
        FROM (SELECT COUNT(*) AS total FROM grouped) c
        LEFT JOIN page p ON TRUE
        LEFT JOIN mdm.item i ON i.item_id = p.item_id
        LEFT JOIN mdm.uom u ON u.uom_id = p.uom_id
        LEFT JOIN mdm.warehouse w ON w.warehouse_id = p.counterpart_warehouse_id
       ORDER BY p.occurred_at DESC, p.inventory_transaction_line_id DESC`;
    const found = rows.filter((row): row is Row & { total: bigint } => row.item_id !== null);
    return pagedResponse(found.map(view), Number(rows[0].total), page);
  }

  /** 목록 한 줄에 합친 LOT 별 줄 — 같은 발생 일시의 줄을 다시 읽어 키 줄과 묶는 기준이 모두 같은 것만 고른다. */
  async lots(lineId: number, scope: InOutScope): Promise<{ items: unknown[] }> {
    const id = BigInt(lineId);
    const when = Prisma.sql`t.occurred_at = (
      SELECT kt.occurred_at FROM inventory.inventory_transaction_line kl
        JOIN inventory.inventory_transaction kt ON kt.inventory_transaction_id = kl.inventory_transaction_id AND kt.business_date = kl.business_date
       WHERE kl.inventory_transaction_line_id = ${id})`;
    const same = Prisma.raw(GROUP_KEYS.map((key) => `e.${key} IS NOT DISTINCT FROM k.${key}`).join(' AND '));
    const rows = await this.prisma.$queryRaw<LotRow[]>`
      WITH entry AS MATERIALIZED (${inOutLines(scope.warehouseId, scope.directionCode, when)})
      SELECT e.inventory_transaction_line_id, e.document_no, e.lot_id, lot.lot_no, e.qty, u.uom_code,
             e.location_id, loc.location_code, loc.location_name, loc.alias_name
        FROM entry k
        JOIN entry e ON ${same}
        JOIN mdm.uom u ON u.uom_id = e.uom_id
        JOIN mdm.location loc ON loc.location_id = e.location_id
        LEFT JOIN trace.lot lot ON lot.lot_id = e.lot_id
       WHERE k.inventory_transaction_line_id = ${id}
       ORDER BY lot.lot_no, e.inventory_transaction_line_id`;
    if (rows.length === 0) throw new NotFoundException('이 창고의 입출고 내역을 찾을 수 없습니다. 목록을 다시 조회하세요.');
    return { items: rows.map(lotView) };
  }
}

function lotView(row: LotRow): Record<string, unknown> {
  return {
    inventoryTransactionLineId: Number(row.inventory_transaction_line_id),
    documentNo: row.document_no,
    lotId: row.lot_id === null ? null : Number(row.lot_id),
    lotNo: row.lot_no,
    qty: Number(row.qty),
    uomCode: row.uom_code,
    locationId: Number(row.location_id),
    locationCode: row.location_code,
    locationName: row.location_name,
    locationAliasName: row.alias_name,
  };
}

function view(row: Row): Record<string, unknown> {
  return {
    inventoryTransactionLineId: Number(row.inventory_transaction_line_id),
    occurredAt: row.occurred_at.toISOString(),
    transactionTypeCode: row.transaction_type_code,
    documentNo: row.document_no,
    documentCount: Number(row.document_count),
    itemId: Number(row.item_id),
    itemCode: row.item_code,
    itemName: row.item_name,
    itemSpec: row.erp_spec,
    qty: Number(row.qty),
    uomCode: row.uom_code,
    lotCount: Number(row.lot_count),
    counterpartTypeCode: row.counterpart_type_code,
    counterpartWarehouseId: row.counterpart_warehouse_id === null ? null : Number(row.counterpart_warehouse_id),
    counterpartWarehouseCode: row.counterpart_warehouse_code,
    cancelled: row.cancelled,
  };
}
