import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { PageMeta, pageRequest, pagedResponse } from '../../common/pagination';
import { firstOnTimeDate, lateWorkingDays } from '../../core/calendar/issue-work-date';
import { PrismaService } from '../../prisma/prisma.service';
import { assertMovementRange, MovementRange, movementCalendar, movementLines } from './movement-lines';
import { MovementStock, movementStock } from './movement-stock';

export interface MovementQuery extends MovementRange {
  itemId?: number;
  resultCode?: ResultCode;
  page?: number;
  size?: number;
}

/** 나쁜 것부터 — 여럿에 걸리면 앞의 것이다(계약 `WarehouseMovementItem.resultCode`). */
const RESULT_CODES = ['QTY_DIFFERENCE', 'RECEIPT_LATE', 'RETURN_LATE', 'IN_TRANSIT', 'MATCHED'] as const;
type ResultCode = (typeof RESULT_CODES)[number];

interface ItemRow {
  item_id: bigint;
  item_code: string;
  item_name: string;
  erp_spec: string | null;
  uom_code: string;
  issued_qty: Prisma.Decimal;
  received_qty: Prisma.Decimal;
  issue_in_transit_qty: Prisma.Decimal;
  difference_qty: Prisma.Decimal;
  returned_qty: Prisma.Decimal;
  return_received_qty: Prisma.Decimal;
  result_code: ResultCode;
}

export interface MovementItem {
  itemId: number;
  itemCode: string;
  itemName: string;
  itemSpec: string | null;
  uomCode: string;
  issuedQty: number;
  receivedQty: number;
  issueInTransitQty: number;
  differenceQty: number;
  returnedQty: number;
  returnReceivedQty: number;
  resultCode: ResultCode;
}

interface DocumentRow {
  document_type_code: 'GOODS_ISSUE' | 'STOCK_TRANSFER';
  document_line_id: bigint;
  document_no: string;
  business_date: Date;
  direction_code: 'ISSUE' | 'RETURN';
  sent_qty: Prisma.Decimal;
  received_qty: Prisma.Decimal | null;
  receipt_id: bigint | null;
  receipt_version_no: number | null;
  open_difference_qty: Prisma.Decimal;
  reason_name: string | null;
  approval_pending: boolean | null;
  version_no: number;
  status_code: MovementDocument['statusCode'];
  late: boolean;
}

/** 그 줄을 받은 수령 하나 — 나머지를 나눠 받으면 여러 건이다. 취소한 수령은 싣지 않는다. */
export interface MovementReceipt {
  shopfloorReceiptId: number;
  shopfloorReceiptNo: string;
  versionNo: number;
  receivedQty: number;
  receivedAt: string;
}

/** 계약 `WarehouseMovementDocument`. 운반 단위는 품목 운반 단위(C 묶음)가 생기면 싣는다. */
export interface MovementDocument {
  documentTypeCode: DocumentRow['document_type_code'];
  documentLineId: number;
  documentNo: string;
  businessDate: string;
  directionCode: DocumentRow['direction_code'];
  carryUnitName: string | null;
  carryUnitCount: number | null;
  sentQty: number;
  receivedQty: number | null;
  shopfloorReceiptId: number | null;
  shopfloorReceiptVersionNo: number | null;
  shopfloorReceipts: MovementReceipt[];
  openDifferenceQty: number;
  differenceReasonName: string | null;
  statusCode: 'RECEIVED' | 'IN_TRANSIT' | 'LATE' | 'DIFFERENCE';
  lateDays: number;
  approvalPending: boolean;
  versionNo: number;
}

/** 창고 간 수불 — 품목 목록 · 상세(웹 W-02-12 · B1 · B2 · 사용자 결정 2026-12-20 · 2026-12-21). */
@Injectable()
export class WarehouseMovementQueryService {
  constructor(private readonly prisma: PrismaService) {}

  async list(query: MovementQuery): Promise<{ items: MovementItem[]; page: PageMeta; resultCounts: Record<ResultCode, number> }> {
    assertMovementRange(query);
    const page = pageRequest(query);
    const items = await this.items(query);
    const picked = query.resultCode === undefined ? Prisma.sql`TRUE` : Prisma.sql`m.result_code = ${query.resultCode}`;
    // 전표 줄을 훑는 일이 거의 전부라 목록과 건수를 한 번에 낸다. 쪽이 비어도 건수 한 줄은 온다.
    const rows = await this.prisma.$queryRaw<(ItemRow & { counts: Partial<Record<ResultCode, number>> | null })[]>`${items}, page AS (
        SELECT m.*, row_number() OVER (ORDER BY array_position(${[...RESULT_CODES]}::text[], m.result_code), m.item_code) AS row_no
          FROM items m WHERE ${picked}
         ORDER BY row_no LIMIT ${page.take} OFFSET ${page.skip}
      )
      SELECT c.counts, p.*
        FROM (SELECT jsonb_object_agg(n.result_code, n.n) AS counts
                FROM (SELECT m.result_code, COUNT(*) AS n FROM items m GROUP BY m.result_code) n) c
        LEFT JOIN page p ON TRUE
       ORDER BY p.row_no`;
    const resultCounts = Object.fromEntries(RESULT_CODES.map((code) => [code, 0])) as Record<ResultCode, number>;
    Object.assign(resultCounts, rows[0]?.counts);
    const total = query.resultCode === undefined
      ? Object.values(resultCounts).reduce((sum, n) => sum + n, 0) : resultCounts[query.resultCode];
    return { ...pagedResponse(rows.filter((row) => row.item_id !== null).map(itemOf), total, page), resultCounts };
  }

  /** 품목 한 줄 · 생산 창고 재고 흐름 · 전표 줄(보낸 업무일 · 전표 번호 순). */
  async detail(itemId: number, query: MovementRange): Promise<{ item: MovementItem; stock: MovementStock; documents: MovementDocument[] }> {
    assertMovementRange(query);
    const item = await this.prisma.item.findUnique({ where: { item_id: itemId }, select: { item_code: true, item_name: true, erp_spec: true, uom: { select: { uom_code: true } } } });
    if (item === null) throw new NotFoundException('없는 품목입니다.');
    const calendar = await movementCalendar(this.prisma, query.plantId);
    const lateBefore = firstOnTimeDate(calendar.today, calendar.days);
    const [[row], stock, documents] = await Promise.all([
      this.prisma.$queryRaw<ItemRow[]>`${this.itemsSql({ ...query, itemId }, lateBefore)} SELECT m.* FROM items m`,
      movementStock(this.prisma, query, BigInt(itemId)),
      this.prisma.$queryRaw<DocumentRow[]>`${movementLines(query, lateBefore, { withReceipt: true })}
        SELECT l.*, cv.code_name AS reason_name
          FROM lines l
          LEFT JOIN mdm.code_group cg ON cg.group_code = 'VARIANCE_REASON' AND cg.is_active
          LEFT JOIN mdm.code_value cv ON cv.code_group_id = cg.code_group_id AND cv.code = l.variance_reason_code
         WHERE l.item_id = ${BigInt(itemId)}
         ORDER BY l.business_date, l.document_no, l.line_no, l.document_line_id`,
    ]);
    const receipts = await this.receiptsOf(documents);
    const empty: MovementItem = {
      itemId, itemCode: item.item_code, itemName: item.item_name, itemSpec: item.erp_spec, uomCode: item.uom.uom_code, issuedQty: 0, receivedQty: 0,
      issueInTransitQty: 0, differenceQty: 0, returnedQty: 0, returnReceivedQty: 0, resultCode: 'MATCHED',
    };
    return {
      item: row === undefined ? empty : itemOf(row),
      stock,
      documents: documents.map((line) => documentOf(
        line, line.document_type_code === 'GOODS_ISSUE' ? receipts.get(line.document_line_id) ?? [] : [],
        (sent) => lateWorkingDays(sent, calendar.today, calendar.days),
      )),
    };
  }

  /** 출고 줄 id → 취소 안 된 수령(받은 순). */
  private async receiptsOf(documents: readonly DocumentRow[]): Promise<Map<bigint, MovementReceipt[]>> {
    const issueLineIds = documents.filter((row) => row.document_type_code === 'GOODS_ISSUE').map((row) => row.document_line_id);
    const rows = await this.prisma.shopfloor_receipt_line.findMany({
      where: { goods_issue_line_id: { in: issueLineIds }, shopfloor_receipt: { status_code: { not: 'CANCELLED' } } },
      select: {
        goods_issue_line_id: true, received_qty: true,
        shopfloor_receipt: { select: { shopfloor_receipt_id: true, shopfloor_receipt_no: true, version_no: true, received_at: true } },
      },
      orderBy: { shopfloor_receipt_id: 'asc' },
    });
    const result = new Map<bigint, MovementReceipt[]>();
    for (const { goods_issue_line_id: lineId, received_qty: qty, shopfloor_receipt: receipt } of rows) {
      result.set(lineId, [...(result.get(lineId) ?? []), {
        shopfloorReceiptId: Number(receipt.shopfloor_receipt_id), shopfloorReceiptNo: receipt.shopfloor_receipt_no,
        versionNo: receipt.version_no, receivedQty: Number(qty), receivedAt: receipt.received_at.toISOString(),
      }]);
    }
    return result;
  }

  /** 품목마다 한 줄 — 결과는 줄들의 차이 · 지연 · 이동 중으로 정한다. */
  private async items(query: MovementQuery): Promise<Prisma.Sql> {
    const calendar = await movementCalendar(this.prisma, query.plantId);
    return this.itemsSql(query, firstOnTimeDate(calendar.today, calendar.days));
  }

  private itemsSql(query: MovementQuery, lateBefore: string): Prisma.Sql {
    const item = query.itemId === undefined ? Prisma.sql`TRUE` : Prisma.sql`l.item_id = ${BigInt(query.itemId)}`;
    return Prisma.sql`${movementLines(query, lateBefore)}, totals AS (
      SELECT l.item_id,
             COALESCE(SUM(l.sent_qty) FILTER (WHERE l.direction_code = 'ISSUE'), 0) AS issued_qty,
             COALESCE(SUM(l.received_qty) FILTER (WHERE l.direction_code = 'ISSUE'), 0) AS received_qty,
             COALESCE(SUM(l.in_transit_qty) FILTER (WHERE l.direction_code = 'ISSUE'), 0) AS issue_in_transit_qty,
             SUM(l.difference_qty) AS difference_qty,
             COALESCE(SUM(l.sent_qty) FILTER (WHERE l.direction_code = 'RETURN'), 0) AS returned_qty,
             COALESCE(SUM(l.received_qty) FILTER (WHERE l.direction_code = 'RETURN'), 0) AS return_received_qty,
             CASE WHEN SUM(l.difference_qty) > 0 THEN 'QTY_DIFFERENCE'
                  WHEN bool_or(l.late AND l.direction_code = 'ISSUE') THEN 'RECEIPT_LATE'
                  WHEN bool_or(l.late AND l.direction_code = 'RETURN') THEN 'RETURN_LATE'
                  WHEN SUM(l.in_transit_qty) > 0 THEN 'IN_TRANSIT'
                  ELSE 'MATCHED' END AS result_code
        FROM lines l
       WHERE ${item}
       GROUP BY l.item_id
    ), items AS MATERIALIZED (
      SELECT t.*, i.item_code, i.item_name, i.erp_spec, u.uom_code
        FROM totals t
        JOIN mdm.item i ON i.item_id = t.item_id
        JOIN mdm.uom u ON u.uom_id = i.base_uom_id
    )`;
  }
}

function itemOf(row: ItemRow): MovementItem {
  return {
    itemId: Number(row.item_id),
    itemCode: row.item_code,
    itemName: row.item_name,
    itemSpec: row.erp_spec,
    uomCode: row.uom_code,
    issuedQty: Number(row.issued_qty),
    receivedQty: Number(row.received_qty),
    issueInTransitQty: Number(row.issue_in_transit_qty),
    differenceQty: Number(row.difference_qty),
    returnedQty: Number(row.returned_qty),
    returnReceivedQty: Number(row.return_received_qty),
    resultCode: row.result_code,
  };
}

/** 상태는 `movementLines` 의 줄 상태다. */
function documentOf(row: DocumentRow, shopfloorReceipts: MovementReceipt[], lateDays: (sent: string) => number): MovementDocument {
  const sent = row.business_date.toISOString().slice(0, 10);
  return {
    documentTypeCode: row.document_type_code,
    documentLineId: Number(row.document_line_id),
    documentNo: row.document_no,
    businessDate: sent,
    directionCode: row.direction_code,
    carryUnitName: null,
    carryUnitCount: null,
    sentQty: Number(row.sent_qty),
    receivedQty: row.received_qty === null ? null : Number(row.received_qty),
    shopfloorReceiptId: row.receipt_id === null ? null : Number(row.receipt_id),
    shopfloorReceiptVersionNo: row.receipt_version_no,
    shopfloorReceipts,
    openDifferenceQty: Number(row.open_difference_qty),
    differenceReasonName: row.reason_name,
    statusCode: row.status_code,
    lateDays: row.late ? lateDays(sent) : 0,
    approvalPending: row.approval_pending === true,
    versionNo: row.version_no,
  };
}
