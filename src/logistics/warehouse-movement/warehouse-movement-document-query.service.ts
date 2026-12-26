import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { PageMeta, pageRequest, pagedResponse } from '../../common/pagination';
import { firstOnTimeDate, lateWorkingDays } from '../../core/calendar/issue-work-date';
import { PrismaService } from '../../prisma/prisma.service';
import { assertMovementRange, MovementRange, movementCalendar, movementLines } from './movement-lines';

/** 나쁜 것부터 — 합친 줄의 상태는 줄들 가운데 앞의 것이다(계약 `WarehouseMovementDocumentRow.statusCode`). */
const STATUS_CODES = ['DIFFERENCE', 'LATE', 'IN_TRANSIT', 'RECEIVED'] as const;
type StatusCode = (typeof STATUS_CODES)[number];
type DirectionCode = 'ISSUE' | 'RETURN';

export interface MovementDocumentQuery extends MovementRange {
  itemId?: number;
  directionCode?: DirectionCode;
  statusCode?: StatusCode;
  page?: number;
  size?: number;
}

interface Row {
  document_type_code: 'GOODS_ISSUE' | 'STOCK_TRANSFER';
  document_no: string;
  business_date: Date;
  direction_code: DirectionCode;
  from_warehouse_id: bigint;
  from_warehouse_code: string;
  from_warehouse_name: string;
  to_warehouse_id: bigint;
  to_warehouse_code: string;
  to_warehouse_name: string;
  item_id: bigint;
  item_code: string;
  item_name: string;
  erp_spec: string | null;
  uom_code: string;
  sent_qty: Prisma.Decimal;
  received_qty: Prisma.Decimal | null;
  in_transit_qty: Prisma.Decimal;
  difference_qty: Prisma.Decimal;
  open_difference_qty: Prisma.Decimal;
  status_code: StatusCode;
  late: boolean;
}

export interface MovementDocumentRow {
  documentTypeCode: Row['document_type_code'];
  documentNo: string;
  businessDate: string;
  directionCode: DirectionCode;
  fromWarehouseId: number;
  fromWarehouseCode: string;
  fromWarehouseName: string;
  toWarehouseId: number;
  toWarehouseCode: string;
  toWarehouseName: string;
  itemId: number;
  itemCode: string;
  itemName: string;
  itemSpec: string | null;
  uomCode: string;
  sentQty: number;
  receivedQty: number | null;
  inTransitQty: number;
  differenceQty: number;
  openDifferenceQty: number;
  statusCode: StatusCode;
  lateDays: number;
}

/** 창고 간 수불 — 전표별 목록(웹 W-02-12 · 사용자 결정 2026-12-23). 품목 목록과 같은 전표 줄을 전표 · 품목 · 창고로 합친다. */
@Injectable()
export class WarehouseMovementDocumentQueryService {
  constructor(private readonly prisma: PrismaService) {}

  async list(query: MovementDocumentQuery): Promise<{ items: MovementDocumentRow[]; page: PageMeta; statusCounts: Record<StatusCode, number> }> {
    assertMovementRange(query);
    const page = pageRequest(query);
    const calendar = await movementCalendar(this.prisma, query.plantId);
    const documents = this.documentsSql(query, firstOnTimeDate(calendar.today, calendar.days));
    const picked = query.statusCode === undefined ? Prisma.sql`TRUE` : Prisma.sql`d.status_code = ${query.statusCode}`;
    const [rows, counts] = await Promise.all([
      this.prisma.$queryRaw<Row[]>`${documents}
        SELECT d.* FROM documents d WHERE ${picked}
         ORDER BY d.business_date DESC, d.document_no DESC, d.item_code, d.from_warehouse_id, d.to_warehouse_id
         LIMIT ${page.take} OFFSET ${page.skip}`,
      this.prisma.$queryRaw<{ status_code: StatusCode; n: bigint }[]>`${documents}
        SELECT d.status_code, COUNT(*) AS n FROM documents d GROUP BY d.status_code`,
    ]);
    const statusCounts = Object.fromEntries(STATUS_CODES.map((code) => [code, 0])) as Record<StatusCode, number>;
    for (const row of counts) statusCounts[row.status_code] = Number(row.n);
    const total = query.statusCode === undefined
      ? Object.values(statusCounts).reduce((sum, n) => sum + n, 0) : statusCounts[query.statusCode];
    const lateDays = (sent: string) => lateWorkingDays(sent, calendar.today, calendar.days);
    return { ...pagedResponse(rows.map((row) => rowOf(row, lateDays)), total, page), statusCounts };
  }

  /** LOT 마다 나뉜 줄을 합친다. 한 전표의 줄은 보낸 업무일이 같다. 받은 양은 받은 줄만 더한다(모두 받기 전이면 null). */
  private documentsSql(query: MovementDocumentQuery, lateBefore: string): Prisma.Sql {
    const item = query.itemId === undefined ? Prisma.sql`TRUE` : Prisma.sql`l.item_id = ${BigInt(query.itemId)}`;
    const direction = query.directionCode === undefined ? Prisma.sql`TRUE` : Prisma.sql`l.direction_code = ${query.directionCode}`;
    const order = [...STATUS_CODES];
    return Prisma.sql`${movementLines(query, lateBefore)}, documents AS (
      SELECT l.document_type_code, l.document_no, l.business_date, l.direction_code,
             fw.warehouse_id AS from_warehouse_id, fw.warehouse_code AS from_warehouse_code, fw.warehouse_name AS from_warehouse_name,
             tw.warehouse_id AS to_warehouse_id, tw.warehouse_code AS to_warehouse_code, tw.warehouse_name AS to_warehouse_name,
             i.item_id, i.item_code, i.item_name, i.erp_spec, u.uom_code,
             SUM(l.sent_qty) AS sent_qty, SUM(l.received_qty) AS received_qty,
             SUM(l.in_transit_qty) AS in_transit_qty, SUM(l.difference_qty) AS difference_qty,
             SUM(l.open_difference_qty) AS open_difference_qty,
             (${order}::text[])[MIN(array_position(${order}::text[], l.status_code))] AS status_code,
             bool_or(l.late) AS late
        FROM lines l
        JOIN mdm.warehouse fw ON fw.warehouse_id = l.from_warehouse_id
        JOIN mdm.warehouse tw ON tw.warehouse_id = l.to_warehouse_id
        JOIN mdm.item i ON i.item_id = l.item_id
        JOIN mdm.uom u ON u.uom_id = i.base_uom_id
       WHERE ${item} AND ${direction}
       GROUP BY l.document_type_code, l.document_id, l.document_no, l.business_date, l.direction_code,
                fw.warehouse_id, tw.warehouse_id, i.item_id, u.uom_code
    )`;
  }
}

/** 지연 근무일 수는 보낸 업무일로만 정해져 합친 줄 가운데 지연인 줄이 하나라도 있으면 그 값이 가장 크다. */
function rowOf(row: Row, lateDays: (sent: string) => number): MovementDocumentRow {
  const sent = row.business_date.toISOString().slice(0, 10);
  return {
    documentTypeCode: row.document_type_code,
    documentNo: row.document_no,
    businessDate: sent,
    directionCode: row.direction_code,
    fromWarehouseId: Number(row.from_warehouse_id),
    fromWarehouseCode: row.from_warehouse_code,
    fromWarehouseName: row.from_warehouse_name,
    toWarehouseId: Number(row.to_warehouse_id),
    toWarehouseCode: row.to_warehouse_code,
    toWarehouseName: row.to_warehouse_name,
    itemId: Number(row.item_id),
    itemCode: row.item_code,
    itemName: row.item_name,
    itemSpec: row.erp_spec,
    uomCode: row.uom_code,
    sentQty: Number(row.sent_qty),
    receivedQty: row.received_qty === null ? null : Number(row.received_qty),
    inTransitQty: Number(row.in_transit_qty),
    differenceQty: Number(row.difference_qty),
    openDifferenceQty: Number(row.open_difference_qty),
    statusCode: row.status_code,
    lateDays: row.late ? lateDays(sent) : 0,
  };
}
