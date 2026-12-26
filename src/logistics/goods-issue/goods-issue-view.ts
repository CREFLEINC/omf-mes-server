import { Prisma } from '@prisma/client';

import type { GoodsIssueSummary } from './goods-issue-summary';

/**
 * 계약 `GoodsIssue`·`GoodsIssueLine` 으로 옮기는 자리. PR ③④⑤ 가 그대로 재사용한다.
 *
 * ⛔ 널이어도 **키를 생략하지 않는다** — `approvalRequestId`·`destinationTypeCode`·
 * `destinationId`·`reasonCode`·`replacementExpected`·`remarks`·`pickingLineId`·
 * `inventoryTransactionLineId` 전부(GR `sourceDocumentTypeCode` 와 다른 판정 — 이 칸들은
 * `type` 에 `null` 이 이미 있어 계약을 통과한다).
 */

export type GoodsIssueRow = Prisma.goods_issueGetPayload<object>;
/** 라인의 LOT 번호와 «이 라인이 만든» 분할 LOT 의 부모 — 조회마다 같은 모양으로 싣는다(피처 008 D-9). */
export const GOODS_ISSUE_LINE_INCLUDE = {
  lot: {
    select: { lot_no: true, source_type_code: true, source_id: true, parent_lot_id: true, parent_lot: { select: { lot_no: true } } },
  },
} satisfies Prisma.goods_issue_lineInclude;
export type GoodsIssueLineRow = Prisma.goods_issue_lineGetPayload<{ include: typeof GOODS_ISSUE_LINE_INCLUDE }>;

const GOODS_ISSUE_SPLIT = 'GOODS_ISSUE_SPLIT';
const PICKING_SPLIT = 'PICKING_SPLIT';

export interface GoodsIssueView extends GoodsIssueSummary {
  goodsIssueId: number;
  goodsIssueNo: string;
  issueTypeCode: string;
  sourceDocumentTypeCode: string;
  sourceDocumentId: number;
  sourceWarehouseId: number;
  destinationTypeCode: string | null;
  destinationId: number | null;
  issuedAt: string;
  statusCode: string;
  /** 단말은 상세(ETag)를 못 불러 목록의 이 값으로 확정한다. */
  versionNo: number;
  reasonCode: string | null;
  replacementExpected: boolean | null;
  approvalRequestId: number | null;
  erpMessageQueued: boolean;
  remarks: string | null;
  bundled: boolean;
  /** 이동 중으로 나간 출고 — 생산창고 입고가 받은 양을 재고로 옮기고, 줄마다 위치를 바로 정할 수 있다. */
  inTransit: boolean;
  postedAt: string | null;
  /** 목록에만 — 화면이 전표마다 결재 요청과 라인을 따로 묻지 않게(사용자 결정 2026-12-26). `lines` 는 `withLines` 일 때. */
  approvalStatusCode?: string | null;
  lines?: GoodsIssueLineView[];
}

export interface GoodsIssueLineView {
  goodsIssueLineId: number;
  goodsIssueId: number;
  lineNo: number;
  pickingLineId: number | null;
  itemId: number;
  lotId: number;
  lotNo: string;
  /** 이 라인이 부분 출고로 분할 LOT 을 만들었으면 원래 LOT — 돌아온 분할 LOT 을 다시 전량 낸 라인은 null 이다. */
  splitFromLotId: number | null;
  splitFromLotNo: string | null;
  issueQty: number;
  uomId: number;
  sourceLocationId: number;
  inventoryTransactionLineId: number | null;
  /** 상세 · 라인 조회에만 — 생산창고 입고가 받은 양과 더 받을 수 있는 양. */
  receivedQty?: number;
  remainingQty?: number;
}

export interface GoodsIssueDetail {
  goodsIssue: GoodsIssueView;
  lines: GoodsIssueLineView[];
}

export function goodsIssueView(row: GoodsIssueRow, summary: GoodsIssueSummary): GoodsIssueView {
  return {
    goodsIssueId: Number(row.goods_issue_id),
    goodsIssueNo: row.goods_issue_no,
    issueTypeCode: row.issue_type_code,
    sourceDocumentTypeCode: row.source_document_type_code,
    sourceDocumentId: Number(row.source_document_id),
    sourceWarehouseId: Number(row.source_warehouse_id),
    destinationTypeCode: row.destination_type_code,
    destinationId: id(row.destination_id),
    issuedAt: row.issued_at.toISOString(),
    statusCode: row.status_code,
    versionNo: row.version_no,
    reasonCode: row.reason_code,
    replacementExpected: row.replacement_expected,
    approvalRequestId: id(row.approval_request_id),
    // 담을 칸이 없다(I-4.md §8-3 ⓕ) — 파생값이라 늘 거짓이다.
    erpMessageQueued: false,
    remarks: row.remarks,
    bundled: row.bundled,
    inTransit: row.in_transit,
    postedAt: row.posted_at?.toISOString() ?? null,
    ...summary,
  };
}

export function goodsIssueLineView(row: GoodsIssueLineRow): GoodsIssueLineView {
  const { lot } = row;
  // 피킹 봉지는 출고 취소로 새 피킹 라인에 옮겨 가도 같은 상자의 봉지다 — 원천 id 와 맞대지 않는다.
  const splitHere =
    lot.source_type_code === PICKING_SPLIT || (lot.source_type_code === GOODS_ISSUE_SPLIT && lot.source_id === row.goods_issue_line_id);
  return {
    goodsIssueLineId: Number(row.goods_issue_line_id),
    goodsIssueId: Number(row.goods_issue_id),
    lineNo: row.line_no,
    pickingLineId: id(row.picking_line_id),
    itemId: Number(row.item_id),
    lotId: Number(row.lot_id),
    lotNo: lot.lot_no,
    splitFromLotId: splitHere ? id(lot.parent_lot_id) : null,
    splitFromLotNo: splitHere ? (lot.parent_lot?.lot_no ?? null) : null,
    issueQty: Number(row.issue_qty),
    uomId: Number(row.uom_id),
    sourceLocationId: Number(row.source_location_id),
    inventoryTransactionLineId: id(row.inventory_transaction_line_id),
  };
}

function id(value: bigint | null): number | null {
  return value === null ? null : Number(value);
}
