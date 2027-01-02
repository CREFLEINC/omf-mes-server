import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ERROR_CODE, field, one } from '../../common/errors';
import { PrismaService } from '../../prisma/prisma.service';
import { goodsIssueLinesWithRemaining } from './goods-issue-query.service';
import { goodsIssueSummaries } from './goods-issue-summary';
import { GoodsIssueLineView, GoodsIssueRow, GoodsIssueView, goodsIssueView } from './goods-issue-view';

export interface ShopfloorReceiptLookupQuery {
  code?: string;
  goodsIssueLineId?: string | number;
}

export interface ReceiptRequestView {
  issueRequestNo: string;
  requestTypeCode: string;
  workOrderId: number | null;
  workOrderNo: string | null;
  destinationLocationId: number | null;
}

export interface ReceiptCandidate {
  goodsIssue: GoodsIssueView;
  lines: GoodsIssueLineView[];
  materialIssueRequest: ReceiptRequestView | null;
}

export interface ShopfloorReceiptLookup {
  lot: { lotId: number; lotNo: string } | null;
  candidates: ReceiptCandidate[];
}

/** PDA 가 라벨 하나를 찍을 때 부르던 조회 여섯 번을 한 번으로 모은다(사용자 승인 2027-01-02). */
@Injectable()
export class ShopfloorReceiptLookupService {
  constructor(private readonly prisma: PrismaService) {}

  async lookup(query: ShopfloorReceiptLookupQuery, plantId?: bigint): Promise<ShopfloorReceiptLookup> {
    const { code, goodsIssueLineId } = query;
    if (code === undefined && goodsIssueLineId === undefined) {
      throw one(field('code', ERROR_CODE.REQUIRED, '번호를 스캔하세요.'));
    }
    if (goodsIssueLineId !== undefined) {
      const candidates = await this.candidates({ goods_issue_line: { some: { goods_issue_line_id: BigInt(goodsIssueLineId) } } }, plantId);
      if (candidates.length > 0 || code === undefined) return { lot: null, candidates };
    }

    const lot = await this.prisma.lot.findFirst({
      where: { lot_no: code, ...(plantId === undefined ? {} : { plant_id: plantId }) },
      select: { lot_id: true, lot_no: true },
      orderBy: { lot_id: 'asc' },
    });
    if (lot === null) return { lot: null, candidates: await this.candidates({ goods_issue_no: code }, plantId) };

    // 같은 LOT 의 폐기 · 반품 출고는 입고할 것이 아니다.
    const issues = await this.candidates(
      { goods_issue_line: { some: { lot_id: lot.lot_id } }, source_document_type_code: 'PICKING_ORDER', status_code: 'POSTED' }, plantId,
    );
    return {
      lot: { lotId: Number(lot.lot_id), lotNo: lot.lot_no },
      candidates: issues.filter((issue) => issue.lines.some((line) => (line.remainingQty ?? 0) > 0)),
    };
  }

  private async candidates(where: Prisma.goods_issueWhereInput, plantId: bigint | undefined): Promise<ReceiptCandidate[]> {
    const rows = await this.prisma.goods_issue.findMany({
      where: { ...where, ...(plantId === undefined ? {} : { warehouse: { plant_id: plantId } }) },
      orderBy: [{ issued_at: 'asc' }, { goods_issue_id: 'asc' }],
    });
    if (rows.length === 0) return [];
    const [summaryOf, linesOf, requestOf] = await Promise.all([
      goodsIssueSummaries(this.prisma, rows),
      goodsIssueLinesWithRemaining(this.prisma, rows.map((row) => row.goods_issue_id)),
      this.requests(rows),
    ]);
    return rows.map((row) => ({
      goodsIssue: goodsIssueView(row, summaryOf(row)),
      lines: linesOf.get(row.goods_issue_id) ?? [],
      materialIssueRequest: requestOf(row),
    }));
  }

  private async requests(issues: readonly GoodsIssueRow[]): Promise<(issue: GoodsIssueRow) => ReceiptRequestView | null> {
    const orders = await this.prisma.picking_order.findMany({
      where: {
        picking_order_id: { in: issues.flatMap((issue) => (issue.source_document_type_code === 'PICKING_ORDER' ? [issue.source_document_id] : [])) },
        source_document_type_code: 'MATERIAL_ISSUE_REQUEST',
      },
      select: { picking_order_id: true, source_document_id: true },
    });
    const requests = await this.prisma.material_issue_request.findMany({
      where: { material_issue_request_id: { in: orders.map((order) => order.source_document_id) } },
      select: {
        material_issue_request_id: true, issue_request_no: true, request_type_code: true, work_order_id: true, destination_location_id: true,
        work_order: { select: { work_order_no: true } },
      },
    });
    const byId = new Map(requests.map((request) => [request.material_issue_request_id, request]));
    const byOrder = new Map(orders.map((order) => [order.picking_order_id, byId.get(order.source_document_id)]));
    return (issue) => {
      const request = issue.source_document_type_code === 'PICKING_ORDER' ? byOrder.get(issue.source_document_id) : undefined;
      if (request === undefined) return null;
      return {
        issueRequestNo: request.issue_request_no,
        requestTypeCode: request.request_type_code,
        workOrderId: request.work_order_id === null ? null : Number(request.work_order_id),
        workOrderNo: request.work_order?.work_order_no ?? null,
        destinationLocationId: request.destination_location_id === null ? null : Number(request.destination_location_id),
      };
    };
  }
}
