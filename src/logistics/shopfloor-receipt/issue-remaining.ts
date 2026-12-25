import { Prisma } from '@prisma/client';

import { ERROR_CODE, ErrorItem, field } from '../../common/errors';
import type { ShopfloorReceiptCreateLine } from './shopfloor-receipt.service';

/** 출고 한 줄의 지금까지 받은 양과 아직 받을 수 있는 양. */
export interface IssueLineRemaining {
  goodsIssueLineId: bigint;
  itemId: bigint;
  lotId: bigint;
  uomId: bigint;
  receivedQty: Prisma.Decimal;
  remainingQty: Prisma.Decimal;
}

const ZERO = new Prisma.Decimal(0);

/**
 * 출고 줄마다 남은 양 = 보낸 − 받은(취소 안 된 수령) − 되돌림·분실 처리(결재 대기 포함) — 덜 받은 출고를 다시 받는다(사용자 결정 2026-12-25).
 * 이동 중 재고를 쓰기 전에 확정한 출고는 확정 때 이미 생산 창고에 섰다 — 수령이 하나라도 있으면 더 받을 것이 없다. 없는 출고면 줄이 없다.
 */
export async function issueRemaining(db: Prisma.TransactionClient, goodsIssueId: bigint | number): Promise<{ received: boolean; lines: IssueLineRemaining[] }> {
  const live = { goods_issue_line: { goods_issue_id: goodsIssueId } };
  const [issue, receivedCount, receipts, resolutions] = await Promise.all([
    db.goods_issue.findUnique({
      where: { goods_issue_id: goodsIssueId },
      select: {
        in_transit: true,
        goods_issue_line: {
          select: { goods_issue_line_id: true, item_id: true, lot_id: true, uom_id: true, issue_qty: true },
          orderBy: { line_no: 'asc' },
        },
      },
    }),
    db.shopfloor_receipt.count({ where: { goods_issue_id: goodsIssueId, status_code: { not: 'CANCELLED' } } }),
    db.shopfloor_receipt_line.groupBy({
      by: ['goods_issue_line_id'], where: { ...live, shopfloor_receipt: { status_code: { not: 'CANCELLED' } } }, _sum: { received_qty: true },
    }),
    db.in_transit_resolution.groupBy({
      by: ['goods_issue_line_id'], where: { ...live, status_code: { in: ['DONE', 'PENDING_APPROVAL'] } }, _sum: { qty: true },
    }),
  ]);
  const receivedOf = new Map(receipts.map((row) => [row.goods_issue_line_id, row._sum.received_qty ?? ZERO]));
  const handledOf = new Map(resolutions.map((row) => [row.goods_issue_line_id, row._sum.qty ?? ZERO]));
  const received = receivedCount > 0;
  return {
    received,
    lines: (issue?.goods_issue_line ?? []).map((line) => {
      const receivedQty = receivedOf.get(line.goods_issue_line_id) ?? ZERO;
      const left = line.issue_qty.minus(receivedQty).minus(handledOf.get(line.goods_issue_line_id) ?? ZERO);
      return {
        goodsIssueLineId: line.goods_issue_line_id,
        itemId: line.item_id,
        lotId: line.lot_id,
        uomId: line.uom_id,
        receivedQty,
        remainingQty: issue?.in_transit !== true && received ? ZERO : left,
      };
    }),
  };
}

/**
 * 본문 줄 = 남은 양이 있는 출고 줄 전건이고 `issuedQty` 는 그 줄의 남은 양이다. 다르면 그사이 다른 사람이 받았거나 처리한 것이라
 * 덮어쓰지 않고 거절한다 — 같은 물건이 두 번 들어가지 않는다.
 */
export function assertLinesAgainstRemaining(
  lines: readonly ShopfloorReceiptCreateLine[],
  issue: { received: boolean; lines: readonly IssueLineRemaining[] },
  errors: ErrorItem[],
): void {
  const byId = new Map(issue.lines.map((row) => [Number(row.goodsIssueLineId), row]));
  const bodyIds = new Set(lines.map((line) => line.goodsIssueLineId));
  if (issue.lines.some((row) => row.remainingQty.greaterThan(0) && !bodyIds.has(Number(row.goodsIssueLineId)))) {
    errors.push(field('lines', ERROR_CODE.LINE_REQUIRED, '출고 라인 전건을 실어야 합니다.'));
  }
  if (issue.received && lines.every((line) => line.receivedQty === 0)) {
    errors.push(field('lines', ERROR_CODE.RANGE, '나머지를 받을 때는 받은 수량을 하나 이상 입력하세요.'));
  }

  lines.forEach((line, index) => {
    const at = `lines[${index}]`;
    const actual = byId.get(line.goodsIssueLineId);
    if (actual === undefined) {
      errors.push(field(`${at}.goodsIssueLineId`, ERROR_CODE.INVALID, '이 라인의 출고가 아닙니다.'));
      return;
    }
    if (line.itemId !== Number(actual.itemId)) errors.push(field(`${at}.itemId`, ERROR_CODE.INVALID, '출고 라인과 품목이 다릅니다.'));
    if (line.lotId !== Number(actual.lotId)) errors.push(field(`${at}.lotId`, ERROR_CODE.INVALID, '출고 라인과 LOT 이 다릅니다.'));
    if (line.uomId !== Number(actual.uomId)) errors.push(field(`${at}.uomId`, ERROR_CODE.INVALID, '출고 라인과 단위가 다릅니다.'));
    if (!actual.remainingQty.greaterThan(0)) {
      errors.push(field(`${at}.goodsIssueLineId`, ERROR_CODE.INVALID, '이 자재는 더 받을 수량이 없습니다. 목록을 새로 고친 뒤 다시 받으세요.'));
    } else if (line.issuedQty !== Number(actual.remainingQty)) {
      errors.push(field(`${at}.issuedQty`, ERROR_CODE.INVALID, `받을 수량이 ${Number(actual.remainingQty)}(으)로 바뀌었습니다. 목록을 새로 고친 뒤 다시 받으세요.`));
    }
  });
}
