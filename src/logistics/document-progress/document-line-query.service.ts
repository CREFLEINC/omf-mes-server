import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { PagedResponse, pageRequest, pagedResponse } from '../../common/pagination/pagination';
import type { components } from '../../contracts/logistics';
import { PrismaService } from '../../prisma/prisma.service';
import { demandWorkOrdersByPickingLine } from '../demand-work-orders';
import { CancelEligibilityService } from './cancel-eligibility.service';
import { DocumentProgressQuery, DocumentProgressQueryService } from './document-progress-query.service';
import { DOCUMENT_TYPES } from './document-type-registry';

export type DocumentProgressLine = components['schemas']['DocumentProgressLine'];
type LineType = 'GOODS_RECEIPT' | 'GOODS_ISSUE';
type ProductionLine = DocumentProgressLine['productionLines'][number];

export type DocumentLineQuery = Omit<DocumentProgressQuery, 'documentTypeCode' | 'itemId' | 'lotId'> & { documentTypeCode: LineType };

const WAREHOUSE = { select: { warehouse_code: true, warehouse_name: true } } as const;
const PARTNER = { select: { partner_code: true, partner_name: true } } as const;
const LINE = { select: { line_code: true, line_name: true, name_vi: true } } as const;
const LINE_COLUMNS = {
  line_no: true,
  item: { select: { item_code: true, item_name: true, erp_spec: true } },
  lot: { select: { lot_no: true } },
  location: { select: { location_code: true, location_name: true, alias_name: true } },
  uom: { select: { uom_code: true } },
} as const;

type LineRow = Prisma.goods_receipt_lineGetPayload<{ select: typeof LINE_COLUMNS }>;

/** 입고 · 출고 전표를 LOT 줄로 편 목록 — 엑셀 다운로드용. 거르는 전표와 순서는 전표 목록과 같다. */
@Injectable()
export class DocumentLineQueryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly documents: DocumentProgressQueryService,
    private readonly eligibility: CancelEligibilityService,
  ) {}

  async list(query: DocumentLineQuery): Promise<PagedResponse<DocumentProgressLine>> {
    const page = pageRequest(query);
    const where = this.documents.buildWhere(DOCUMENT_TYPES[query.documentTypeCode], query);
    const { items, total } = await (query.documentTypeCode === 'GOODS_RECEIPT' ? this.receipts(where, page) : this.issues(where, page));
    if (query.cancellableOnly !== true) return pagedResponse(items, total, page);

    // 전표 목록과 같다 — 쪽을 읽은 뒤에 거르고 전체 수는 거르기 전이다.
    const documentIds = [...new Set(items.map((item) => item.documentId))];
    const judged = await Promise.all(documentIds.map((id) => this.eligibility.evaluate(this.prisma, query.documentTypeCode, BigInt(id))));
    const cancellable = new Set(documentIds.filter((_, index) => judged[index].cancellable));
    return pagedResponse(items.filter((item) => cancellable.has(item.documentId)), total, page);
  }

  private async receipts(document: Prisma.goods_receiptWhereInput, page: { skip: number; take: number }) {
    const where = { goods_receipt: document };
    const [rows, total] = await Promise.all([
      this.prisma.goods_receipt_line.findMany({
        where, skip: page.skip, take: page.take,
        orderBy: [{ goods_receipt: { receipt_datetime: 'desc' } }, { goods_receipt_id: 'desc' }, { line_no: 'asc' }],
        select: {
          ...LINE_COLUMNS, expected_qty: true, receipt_qty: true,
          goods_receipt: {
            select: {
              goods_receipt_id: true, goods_receipt_no: true, receipt_datetime: true, receipt_type_code: true, status_code: true,
              warehouse: WAREHOUSE,
            },
          },
          inbound_receipt_line: { select: { inbound_receipt: { select: { partner: PARTNER } } } },
        },
      }),
      this.prisma.goods_receipt_line.count({ where }),
    ]);
    const items = rows.map((row): DocumentProgressLine => ({
      documentId: Number(row.goods_receipt.goods_receipt_id),
      documentNo: row.goods_receipt.goods_receipt_no,
      documentDate: dateOf(row.goods_receipt.receipt_datetime),
      documentSubTypeCode: row.goods_receipt.receipt_type_code,
      statusCode: row.goods_receipt.status_code,
      warehouse: warehouseView(row.goods_receipt.warehouse),
      toWarehouse: null,
      supplier: partnerView(row.inbound_receipt_line?.inbound_receipt.partner),
      customer: null,
      productionLines: [],
      ...lineView(row),
      plannedQty: Number(row.expected_qty ?? row.receipt_qty),
      processedQty: Number(row.receipt_qty),
    }));
    return { items, total };
  }

  private async issues(document: Prisma.goods_issueWhereInput, page: { skip: number; take: number }) {
    const where = { goods_issue: document };
    const [rows, total] = await Promise.all([
      this.prisma.goods_issue_line.findMany({
        where, skip: page.skip, take: page.take,
        orderBy: [{ goods_issue: { issued_at: 'desc' } }, { goods_issue_id: 'desc' }, { line_no: 'asc' }],
        select: {
          ...LINE_COLUMNS, picking_line_id: true, issue_qty: true,
          goods_issue: {
            select: {
              goods_issue_id: true, goods_issue_no: true, issued_at: true, issue_type_code: true, status_code: true,
              source_document_type_code: true, source_document_id: true, destination_type_code: true, destination_id: true,
              warehouse: WAREHOUSE,
            },
          },
        },
      }),
      this.prisma.goods_issue_line.count({ where }),
    ]);
    const issues = rows.map((row) => row.goods_issue);
    const sourceIds = (type: string) => [...new Set(issues.flatMap((issue) => issue.source_document_type_code === type ? [issue.source_document_id] : []))];
    const [demandOf, locations, shipments, results] = await Promise.all([
      demandWorkOrdersByPickingLine(this.prisma, rows.flatMap((row) => row.picking_line_id ?? [])),
      this.prisma.location.findMany({
        where: { location_id: { in: [...new Set(issues.flatMap((issue) => issue.destination_type_code === 'LOCATION' ? issue.destination_id ?? [] : []))] } },
        select: { location_id: true, warehouse: WAREHOUSE },
      }),
      this.prisma.shipment.findMany({
        where: { shipment_id: { in: sourceIds('SHIPMENT') } },
        select: { shipment_id: true, shipment_request: { select: { partner_shipment_request_customer_idTopartner: PARTNER } } },
      }),
      // 실적이 자동으로 뺀 자재 출고는 피킹 줄이 없다 — 그 실적의 W/O 로 라인을 찾는다.
      this.prisma.production_result.findMany({
        where: { production_result_id: { in: sourceIds('PRODUCTION_RESULT') } },
        select: { production_result_id: true, work_order: { select: { production_line: LINE } } },
      }),
    ]);
    const warehouseOf = new Map(locations.map((row) => [row.location_id, row.warehouse]));
    const customerOf = new Map(shipments.map((row) => [row.shipment_id, row.shipment_request.partner_shipment_request_customer_idTopartner]));
    const resultLineOf = new Map(results.map((row) => [row.production_result_id, row.work_order.production_line]));
    const productionLines = (row: (typeof rows)[number]): ProductionLine[] => {
      if (row.picking_line_id !== null) return distinctLines(demandOf([row.picking_line_id]).map((workOrder) => workOrder.productionLine));
      if (row.goods_issue.source_document_type_code !== 'PRODUCTION_RESULT') return [];
      const line = resultLineOf.get(row.goods_issue.source_document_id);
      return line ? [{ lineCode: line.line_code, lineName: line.line_name, nameVi: line.name_vi }] : [];
    };
    const items = rows.map((row): DocumentProgressLine => {
      const issue = row.goods_issue;
      const toWarehouse = issue.destination_type_code === 'LOCATION' && issue.destination_id !== null ? warehouseOf.get(issue.destination_id) : undefined;
      return {
        documentId: Number(issue.goods_issue_id),
        documentNo: issue.goods_issue_no,
        documentDate: dateOf(issue.issued_at),
        documentSubTypeCode: issue.issue_type_code,
        statusCode: issue.status_code,
        warehouse: warehouseView(issue.warehouse),
        toWarehouse: toWarehouse === undefined ? null : warehouseView(toWarehouse),
        supplier: null,
        customer: issue.source_document_type_code === 'SHIPMENT' ? partnerView(customerOf.get(issue.source_document_id)) : null,
        productionLines: productionLines(row),
        ...lineView(row),
        plannedQty: Number(row.issue_qty),
        processedQty: Number(row.issue_qty),
      };
    });
    return { items, total };
  }
}

function lineView(row: LineRow) {
  return {
    lineNo: row.line_no,
    itemCode: row.item.item_code,
    itemName: row.item.item_name,
    spec: row.item.erp_spec,
    lotNo: row.lot.lot_no,
    location: { code: row.location.location_code, name: row.location.location_name, alias: row.location.alias_name },
    unitCode: row.uom.uom_code,
  };
}

function warehouseView(row: { warehouse_code: string; warehouse_name: string }) {
  return { code: row.warehouse_code, name: row.warehouse_name };
}

function partnerView(row: { partner_code: string; partner_name: string } | undefined) {
  return row === undefined ? null : { code: row.partner_code, name: row.partner_name };
}

function distinctLines(lines: readonly ({ lineCode: string; lineName: string; nameVi: string | null } | null)[]): ProductionLine[] {
  const byCode = new Map<string, ProductionLine>();
  for (const line of lines) if (line !== null) byCode.set(line.lineCode, { lineCode: line.lineCode, lineName: line.lineName, nameVi: line.nameVi });
  return [...byCode.values()];
}

/** 전표 목록의 `documentDate` 와 같은 UTC 날짜. */
function dateOf(date: Date): string {
  return date.toISOString().slice(0, 10);
}
