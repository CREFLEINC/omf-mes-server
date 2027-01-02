import { Prisma } from '@prisma/client';

import { ERROR_CODE, ErrorItem, field } from '../../common/errors';
import { PRODUCTION_WAREHOUSE } from '../../core/material-issue/production-warehouse';
import type { TerminalListScope } from '../terminal-list-scope';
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

/** 출고 한 장의 수령 상태. `received` 는 취소 안 된 수령이 하나라도 있는가다. */
export interface IssueRemaining {
  inTransit: boolean;
  received: boolean;
  lines: IssueLineRemaining[];
}

/**
 * 출고 줄마다 남은 양 = 보낸 − 받은(취소 안 된 수령) − 되돌림·분실 처리(결재 대기 포함) — 덜 받은 출고를 다시 받는다(사용자 결정 2026-12-25).
 * 이동 중 재고를 쓰기 전에 확정한 출고는 확정 때 이미 생산 창고에 섰다 — 수령이 하나라도 있으면 더 받을 것이 없다.
 */
export async function issuesRemaining(db: Prisma.TransactionClient, goodsIssueIds: readonly bigint[]): Promise<Map<bigint, IssueRemaining>> {
  if (goodsIssueIds.length === 0) return new Map();
  const goods_issue_id = { in: [...goodsIssueIds] };
  const [issues, receipts, resolutions] = await Promise.all([
    db.goods_issue.findMany({
      where: { goods_issue_id },
      select: {
        goods_issue_id: true,
        in_transit: true,
        shopfloor_receipt: { where: { status_code: { not: 'CANCELLED' } }, select: { shopfloor_receipt_id: true }, take: 1 },
        goods_issue_line: {
          select: { goods_issue_line_id: true, item_id: true, lot_id: true, uom_id: true, issue_qty: true },
          orderBy: { line_no: 'asc' },
        },
      },
    }),
    db.shopfloor_receipt_line.groupBy({
      by: ['goods_issue_line_id'],
      where: { goods_issue_line: { goods_issue_id }, shopfloor_receipt: { status_code: { not: 'CANCELLED' } } },
      _sum: { received_qty: true },
    }),
    db.in_transit_resolution.groupBy({
      by: ['goods_issue_line_id'],
      where: { goods_issue_line: { goods_issue_id }, status_code: { in: ['DONE', 'PENDING_APPROVAL'] } },
      _sum: { qty: true },
    }),
  ]);
  const receivedOf = new Map(receipts.map((row) => [row.goods_issue_line_id, row._sum.received_qty ?? ZERO]));
  const handledOf = new Map(resolutions.map((row) => [row.goods_issue_line_id, row._sum.qty ?? ZERO]));
  return new Map(issues.map((issue) => {
    const received = issue.shopfloor_receipt.length > 0;
    return [issue.goods_issue_id, {
      inTransit: issue.in_transit,
      received,
      lines: issue.goods_issue_line.map((line) => {
        const receivedQty = receivedOf.get(line.goods_issue_line_id) ?? ZERO;
        const left = line.issue_qty.minus(receivedQty).minus(handledOf.get(line.goods_issue_line_id) ?? ZERO);
        return {
          goodsIssueLineId: line.goods_issue_line_id,
          itemId: line.item_id,
          lotId: line.lot_id,
          uomId: line.uom_id,
          receivedQty,
          remainingQty: !issue.in_transit && received ? ZERO : left,
        };
      }),
    }];
  }));
}

/** 출고 한 장 — 없는 출고면 줄이 없다. */
export async function issueRemaining(db: Prisma.TransactionClient, goodsIssueId: bigint | number): Promise<IssueRemaining> {
  return (await issuesRemaining(db, [BigInt(goodsIssueId)])).get(BigInt(goodsIssueId)) ?? { inTransit: false, received: false, lines: [] };
}

/**
 * 덜 받은 출고 — 취소 안 된 수령이 있고 더 받을 양이 남은 출고 id. 목록 · 단말 건수 · 요청 상세가 이 하나를 쓴다.
 * 이동 중 재고에서 거꾸로 찾는다 — 다 받은 출고는 계속 쌓이지만 이동 중 재고는 늘 적다.
 * `MATERIALIZED` 를 빼지 않는다 — 빼면 PostgreSQL 이 다 받은 출고의 수령부터 더한다.
 */
export async function partiallyReceivedIssueIds(db: Prisma.TransactionClient): Promise<bigint[]> {
  const rows = await db.$queryRaw<{ goods_issue_id: bigint }[]>`
    WITH line AS MATERIALIZED (
      SELECT DISTINCT gil.goods_issue_line_id, gil.goods_issue_id, gil.issue_qty
        FROM inventory.inventory_balance b
        JOIN logistics.goods_issue_line gil ON gil.lot_id = b.lot_id
        JOIN logistics.goods_issue gi ON gi.goods_issue_id = gil.goods_issue_id
       WHERE b.inventory_status_code = 'IN_TRANSIT' AND b.on_hand_qty > 0
         AND gi.in_transit AND gi.status_code = 'POSTED' AND gi.source_document_type_code = 'PICKING_ORDER'
         AND EXISTS (SELECT 1 FROM logistics.shopfloor_receipt sr WHERE sr.goods_issue_id = gi.goods_issue_id AND sr.status_code <> 'CANCELLED')
    )
    SELECT DISTINCT line.goods_issue_id
      FROM line
     WHERE line.issue_qty
           > COALESCE((SELECT SUM(srl.received_qty) FROM logistics.shopfloor_receipt_line srl
                         JOIN logistics.shopfloor_receipt sr ON sr.shopfloor_receipt_id = srl.shopfloor_receipt_id
                        WHERE srl.goods_issue_line_id = line.goods_issue_line_id AND sr.status_code <> 'CANCELLED'), 0)
           + COALESCE((SELECT SUM(r.qty) FROM logistics.in_transit_resolution r
                        WHERE r.goods_issue_line_id = line.goods_issue_line_id AND r.status_code IN ('DONE', 'PENDING_APPROVAL')), 0)`;
  return rows.map((row) => row.goods_issue_id);
}

/**
 * 나갔지만 아직 다 받지 않은 출고(`gi`) — 한 번도 안 받았거나 덜 받은 것(`partial` = `partiallyReceivedIssueIds`).
 * 되돌림 · 분실로 모두 처리한 출고는 더 받을 것이 없어 뺀다.
 */
const unreceivedIssue = (partial: bigint[]) => Prisma.sql`gi.status_code = 'POSTED'
       AND (gi.goods_issue_id = ANY(${partial}::bigint[])
         OR (NOT EXISTS (SELECT 1 FROM logistics.shopfloor_receipt sr WHERE sr.goods_issue_id = gi.goods_issue_id AND sr.status_code <> 'CANCELLED')
           AND EXISTS (SELECT 1 FROM logistics.goods_issue_line gil WHERE gil.goods_issue_id = gi.goods_issue_id
                          AND gil.issue_qty > COALESCE((SELECT SUM(x.qty) FROM logistics.in_transit_resolution x
                                WHERE x.goods_issue_line_id = gil.goods_issue_line_id AND x.status_code IN ('DONE', 'PENDING_APPROVAL')), 0))))`;

/** 생산 창고가 아직 다 받지 않은 출고가 있는 창고 보충 요청(사용자 결정 2026-12-26). */
export async function requestsWithUnreceivedIssue(db: Prisma.TransactionClient): Promise<bigint[]> {
  const partial = await partiallyReceivedIssueIds(db);
  const rows = await db.$queryRaw<{ id: bigint }[]>`
    SELECT DISTINCT r.material_issue_request_id AS id
      FROM logistics.goods_issue gi
      JOIN logistics.picking_order po ON gi.source_document_type_code = 'PICKING_ORDER' AND po.picking_order_id = gi.source_document_id
      JOIN logistics.material_issue_request r
        ON po.source_document_type_code = 'MATERIAL_ISSUE_REQUEST' AND r.material_issue_request_id = po.source_document_id
     WHERE r.request_type_code = 'REPLENISHMENT' AND ${unreceivedIssue(partial)}`;
  return rows.map((row) => row.id);
}

/** 단말이 받는 창고(`tw`) — 그 창고, 창고 없는 단말이면 공장의 생산 창고. */
export const receivingAt = (terminal?: TerminalListScope): Prisma.Sql => terminal === undefined ? Prisma.empty
  : terminal.warehouseId === null ? Prisma.sql`AND tw.plant_id = ${terminal.plantId} AND tw.warehouse_type_code = ${PRODUCTION_WAREHOUSE}`
    : Prisma.sql`AND tw.warehouse_id = ${terminal.warehouseId}`;

/**
 * 받을 출고가 남은 피킹 지시서(PDA 자재 입고 · 사용자 승인 2027-01-02). 단말이면 `shopfloorReceiptWhere` 처럼 그 창고로 온 것만,
 * 창고 없는 단말이면 공장의 생산 창고로 온 것이다.
 */
export async function ordersWithUnreceivedIssue(db: Prisma.TransactionClient, terminal?: TerminalListScope): Promise<bigint[]> {
  const partial = await partiallyReceivedIssueIds(db);
  const rows = await db.$queryRaw<{ id: bigint }[]>`
    SELECT DISTINCT po.picking_order_id AS id
      FROM logistics.goods_issue gi
      JOIN logistics.picking_order po ON gi.source_document_type_code = 'PICKING_ORDER' AND po.picking_order_id = gi.source_document_id
      JOIN mdm.location dl ON gi.destination_type_code = 'LOCATION' AND dl.location_id = gi.destination_id
      JOIN mdm.warehouse tw ON tw.warehouse_id = dl.warehouse_id AND tw.warehouse_id <> po.warehouse_id
     WHERE ${unreceivedIssue(partial)} ${receivingAt(terminal)}`;
  return rows.map((row) => row.id);
}

/**
 * 이동 중으로 보낸 출고는 남은 줄 가운데 확인한 것만 실어도 된다 — 안 실은 줄은 이동 중에 남아 나중에 받는다(사용자 승인 2027-01-02).
 * 그 밖의 출고는 한 번만 받으므로 남은 줄 전건이다. `issuedQty` 는 그 줄의 남은 양이다. 다르면 그사이 다른 사람이 받았거나 처리한 것이라
 * 덮어쓰지 않고 거절한다 — 같은 물건이 두 번 들어가지 않는다.
 */
export function assertLinesAgainstRemaining(
  lines: readonly ShopfloorReceiptCreateLine[],
  issue: IssueRemaining,
  errors: ErrorItem[],
): void {
  const byId = new Map(issue.lines.map((row) => [Number(row.goodsIssueLineId), row]));
  const bodyIds = new Set(lines.map((line) => line.goodsIssueLineId));
  if (!issue.inTransit && issue.lines.some((row) => row.remainingQty.greaterThan(0) && !bodyIds.has(Number(row.goodsIssueLineId)))) {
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
