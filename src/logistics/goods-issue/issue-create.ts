import type { goods_issue_line, Prisma } from '@prisma/client';

import type { GoodsIssueLineWriteInput } from './issue-posting';

interface IssueCreateLine {
  pickingLineId?: number | bigint | null;
  itemId: number | bigint;
  lotId: number | bigint;
  issueQty: number | Prisma.Decimal;
  uomId: number | bigint;
  sourceLocationId: number | bigint;
}

interface IssueCreateInput {
  goodsIssueNo: string;
  issueTypeCode: string;
  sourceDocumentTypeCode: string;
  sourceDocumentId: number | bigint;
  sourceWarehouseId: number | bigint;
  destinationTypeCode: string | null;
  destinationId: bigint | null;
  issuedAt: Date;
  reasonCode?: string | null;
  replacementExpected?: boolean | null;
  remarks?: string | null;
  bundled?: boolean;
  createdBy: bigint | null;
  lines: readonly IssueCreateLine[];
}

/** 검증된 입력으로 등록 전표를 만든다. 채번·tx·확정·감사는 호출자가 담당한다. */
export async function createIssue(tx: Prisma.TransactionClient, input: IssueCreateInput) {
  const issue = await tx.goods_issue.create({ data: headerData(input, input.goodsIssueNo) });
  // 줄마다 따로 만들면 소포장 500봉지 출고가 이것만 500번이다 — 한 번에 만든다.
  const created = await tx.goods_issue_line.createManyAndReturn({ data: lineData(input, issue.goods_issue_id, input.lines) });
  return { issue, lines: writtenLines(created) };
}

/** 머리 값이 같은 출고 여러 건을 문장 두 개로 만든다(대차 여러 대) — 받은 순서대로 돌려준다. */
export async function createIssues(
  tx: Prisma.TransactionClient, input: Omit<IssueCreateInput, 'goodsIssueNo' | 'lines'>, documents: readonly Pick<IssueCreateInput, 'goodsIssueNo' | 'lines'>[],
): Promise<{ goodsIssueId: bigint; goodsIssueNo: string; lines: GoodsIssueLineWriteInput[] }[]> {
  const issues = await tx.goods_issue.createManyAndReturn({
    data: documents.map((document) => headerData(input, document.goodsIssueNo)), select: { goods_issue_id: true, goods_issue_no: true },
  });
  const idOf = new Map(issues.map((issue) => [issue.goods_issue_no, issue.goods_issue_id]));
  const created = await tx.goods_issue_line.createManyAndReturn({
    data: documents.flatMap((document) => lineData(input, idOf.get(document.goodsIssueNo) as bigint, document.lines)),
  });
  return documents.map(({ goodsIssueNo }) => {
    const goodsIssueId = idOf.get(goodsIssueNo) as bigint;
    return { goodsIssueId, goodsIssueNo, lines: writtenLines(created.filter((row) => row.goods_issue_id === goodsIssueId)) };
  });
}

function headerData(input: Omit<IssueCreateInput, 'goodsIssueNo' | 'lines'>, goodsIssueNo: string) {
  return {
    goods_issue_no: goodsIssueNo,
    issue_type_code: input.issueTypeCode,
    source_document_type_code: input.sourceDocumentTypeCode,
    source_document_id: input.sourceDocumentId,
    source_warehouse_id: input.sourceWarehouseId,
    destination_type_code: input.destinationTypeCode,
    destination_id: input.destinationId,
    issued_at: input.issuedAt,
    status_code: 'REGISTERED',
    ...(input.reasonCode === undefined ? {} : { reason_code: input.reasonCode }),
    ...(input.replacementExpected === undefined ? {} : { replacement_expected: input.replacementExpected }),
    ...(input.remarks === undefined ? {} : { remarks: input.remarks }),
    ...(input.bundled === undefined ? {} : { bundled: input.bundled }),
    created_by: input.createdBy,
  };
}

function lineData(input: Pick<IssueCreateInput, 'createdBy'>, goodsIssueId: bigint, lines: readonly IssueCreateLine[]) {
  return lines.map((line, index) => ({
    goods_issue_id: goodsIssueId,
    // 요청의 순서를 유지하며 ID와 순번은 서버가 정한다.
    line_no: index + 1,
    picking_line_id: line.pickingLineId ?? null,
    item_id: line.itemId,
    lot_id: line.lotId,
    issue_qty: line.issueQty,
    uom_id: line.uomId,
    source_location_id: line.sourceLocationId,
    created_by: input.createdBy,
  }));
}

function writtenLines(created: goods_issue_line[]): GoodsIssueLineWriteInput[] {
  // 돌아온 순서에 기대지 않는다 — 줄 번호로 요청 순서를 되찾는다.
  return created.sort((a, b) => a.line_no - b.line_no).map((row) => ({
    goodsIssueLineId: row.goods_issue_line_id,
    pickingLineId: row.picking_line_id,
    itemId: row.item_id,
    lotId: row.lot_id,
    issueQty: row.issue_qty,
    uomId: row.uom_id,
    sourceLocationId: row.source_location_id,
  }));
}
