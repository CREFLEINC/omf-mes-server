import { transferCoverage } from '../../core/material-issue/planned-stock';

import { PrismaService } from '../../prisma/prisma.service';

/** 아직 출고되지 않은 출고 요청 상태 — 대기(출고 작업일 전)와 배포(피킹 중). 출고 완료·취소·닫힘은 뺀다. */
const OPEN_REQUEST = ['WAITING', 'REGISTERED'];

/**
 * 그 W/O 의 출고 요청 가운데 아직 덜 나간 줄(사용자 결정 2026-12-17) — POP 투입 화면이 출고 LOT 만 보고
 * 「모든 자재 투입 완료」를 띄우지 않게, 요청은 있는데 출고되지 않은 품목을 함께 돌려준다. 남은 양 = 요청 − 출고 − 넘김으로 덮인 양.
 */
export async function pendingIssuesOf(prisma: PrismaService, workOrderId: bigint) {
  const lines = await prisma.material_issue_request_line.findMany({
    where: { material_issue_request: { work_order_id: workOrderId, status_code: { in: OPEN_REQUEST }, closed_at: null, cancelled_at: null } },
    orderBy: [{ material_issue_request_id: 'asc' }, { material_issue_request_line_id: 'asc' }],
    select: {
      material_issue_request_line_id: true, requested_qty: true, issued_qty: true, item_id: true, uom_id: true,
      item: { select: { item_code: true, item_name: true } },
      uom: { select: { uom_code: true } },
      material_issue_request: { select: { material_issue_request_id: true, issue_request_no: true, status_code: true, issue_work_date: true } },
    },
  });
  if (!lines.length) return [];
  const covered = await transferCoverage(prisma, [workOrderId]);
  return lines.flatMap((line) => {
    const remaining = line.requested_qty.minus(line.issued_qty).minus(covered.get(line.material_issue_request_line_id) ?? 0);
    if (remaining.lte(0)) return [];
    const request = line.material_issue_request;
    return [{
      materialIssueRequestId: Number(request.material_issue_request_id), materialIssueRequestNo: request.issue_request_no,
      statusCode: request.status_code, issueWorkDate: request.issue_work_date?.toISOString().slice(0, 10) ?? null,
      itemId: Number(line.item_id), itemCode: line.item.item_code, itemName: line.item.item_name,
      requestedQty: line.requested_qty.toNumber(), issuedQty: line.issued_qty.toNumber(),
      remainingQty: remaining.toNumber(),
      uomId: Number(line.uom_id), uomCode: line.uom.uom_code,
    }];
  });
}

export type PendingIssueView = Awaited<ReturnType<typeof pendingIssuesOf>>[number];
