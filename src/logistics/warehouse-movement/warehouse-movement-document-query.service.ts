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

/** 상태 조건을 빼고 센 건수 — 줄마다 같은 값이 실린다. */
interface Counted {
  counts: Partial<Record<StatusCode, number>> | null;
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
    // 전표 줄을 훑는 일이 거의 전부라 목록과 건수를 한 번에 낸다. 쪽이 비어도 건수 한 줄은 온다.
    const rows = await this.prisma.$queryRaw<(Row & Counted)[]>`${documents}, page AS (
        SELECT d.*, fw.warehouse_code AS from_warehouse_code, fw.warehouse_name AS from_warehouse_name,
               tw.warehouse_code AS to_warehouse_code, tw.warehouse_name AS to_warehouse_name,
               i.item_code, i.item_name, i.erp_spec, u.uom_code,
               row_number() OVER (ORDER BY d.business_date DESC, d.document_no DESC, i.item_code, d.from_warehouse_id, d.to_warehouse_id) AS row_no
          FROM documents d
          JOIN mdm.item i ON i.item_id = d.item_id
          JOIN mdm.uom u ON u.uom_id = i.base_uom_id
          JOIN mdm.warehouse fw ON fw.warehouse_id = d.from_warehouse_id
          JOIN mdm.warehouse tw ON tw.warehouse_id = d.to_warehouse_id
         WHERE ${picked}
         ORDER BY row_no LIMIT ${page.take} OFFSET ${page.skip}
      )
      SELECT c.counts, p.*
        FROM (SELECT jsonb_object_agg(n.status_code, n.n) AS counts
                FROM (SELECT d.status_code, COUNT(*) AS n FROM documents d GROUP BY d.status_code) n) c
        LEFT JOIN page p ON TRUE
       ORDER BY p.row_no`;
    const statusCounts = Object.fromEntries(STATUS_CODES.map((code) => [code, 0])) as Record<StatusCode, number>;
    Object.assign(statusCounts, rows[0]?.counts);
    const total = query.statusCode === undefined
      ? Object.values(statusCounts).reduce((sum, n) => sum + n, 0) : statusCounts[query.statusCode];
    const lateDays = (sent: string) => lateWorkingDays(sent, calendar.today, calendar.days);
    return { ...pagedResponse(rows.filter((row) => row.item_id !== null).map((row) => rowOf(row, lateDays)), total, page), statusCounts };
  }

  /** LOT 마다 나뉜 줄을 합친다. 한 전표의 줄은 보낸 업무일이 같다. 받은 양은 받은 줄만 더한다(모두 받기 전이면 null). */
  private documentsSql(query: MovementDocumentQuery, lateBefore: string): Prisma.Sql {
    const item = query.itemId === undefined ? Prisma.sql`TRUE` : Prisma.sql`l.item_id = ${BigInt(query.itemId)}`;
    const direction = query.directionCode === undefined ? Prisma.sql`TRUE` : Prisma.sql`l.direction_code = ${query.directionCode}`;
    const order = [...STATUS_CODES];
    return Prisma.sql`${movementLines(query, lateBefore)}, documents AS MATERIALIZED (
      SELECT l.document_type_code, MIN(l.document_no) AS document_no, l.business_date, l.direction_code,
             l.from_warehouse_id, l.to_warehouse_id, l.item_id,
             SUM(l.sent_qty) AS sent_qty, SUM(l.received_qty) AS received_qty,
             SUM(l.in_transit_qty) AS in_transit_qty, SUM(l.difference_qty) AS difference_qty,
             SUM(l.open_difference_qty) AS open_difference_qty,
             (${order}::text[])[MIN(array_position(${order}::text[], l.status_code))] AS status_code,
             bool_or(l.late) AS late
        FROM lines l
       WHERE ${item} AND ${direction}
       GROUP BY l.document_type_code, l.document_id, l.business_date, l.direction_code, l.from_warehouse_id, l.to_warehouse_id, l.item_id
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
