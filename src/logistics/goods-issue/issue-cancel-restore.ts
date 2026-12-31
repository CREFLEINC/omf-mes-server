import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PICKING_SPLIT_SOURCE } from '../../core/lot';
import { lockBalancesByLots, withoutInTransit } from '../../core/inventory-posting/balance-lock';
import { pickBalances, type PickMove } from '../../core/inventory-posting/reservation-qty';
import { lockLots } from '../../core/lot/lot-picking-lock';
import { ContractException, ERROR_CODE, field } from '../../common/errors';
import { lockMaterialPick } from '../../core/material-issue/picking-lock';

/** 끝난 W/O — 출고를 취소해도 그 요청·지시서를 다시 열지 않는다. 열면 닫아 줄 사람이 없다. */
const ENDED_WORK_ORDER = ['CANCELLED', 'CLOSED'];

/**
 * 역전기가 잔액을 잠그기 전에 W/O → 피킹 헤더 → 요청 → 라인 → LOT 순서로 잠근다. W/O 취소·마감의 요청 정리
 * (`settleWorkOrderRequests`)와 같은 순서이고, W/O 를 먼저 잡아야 그사이 끝난 W/O 의 요청을 다시 열지 않는다.
 * W/O 는 투입 등록(`FOR SHARE`)과도 줄을 서게 `FOR NO KEY UPDATE` 로 잡는다.
 */
export async function lockCancelledIssuePicking(tx: Prisma.TransactionClient, issueId: bigint): Promise<void> {
  const issue = await tx.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: issueId }, select: { source_document_type_code: true, source_document_id: true } });
  if (issue.source_document_type_code !== 'PICKING_ORDER') return;
  const orderId = issue.source_document_id;
  const order = await tx.picking_order.findUniqueOrThrow({ where: { picking_order_id: orderId }, select: { source_document_type_code: true, source_document_id: true } });
  const requestId = order.source_document_type_code === 'MATERIAL_ISSUE_REQUEST' ? order.source_document_id : null;
  if (requestId !== null) {
    await tx.$queryRaw`
      SELECT work_order_id FROM production.work_order
       WHERE work_order_id = (SELECT work_order_id FROM logistics.material_issue_request WHERE material_issue_request_id = ${requestId}) FOR NO KEY UPDATE`;
  }
  // 피킹은 라인을 잡은 채 새 라인을 넣어 헤더를 기다린다 — 헤더를 먼저 잡기 전에 피킹과 직렬화해야 교착하지 않는다.
  await lockMaterialPick(tx, orderId);
  await tx.$queryRaw`SELECT picking_order_id FROM logistics.picking_order WHERE picking_order_id = ${orderId} FOR UPDATE`;
  if (requestId !== null) {
    await tx.$queryRaw`SELECT material_issue_request_id FROM logistics.material_issue_request WHERE material_issue_request_id = ${requestId} FOR UPDATE`;
  }
  const lines = await tx.$queryRaw<{ lot_id: bigint }[]>`SELECT lot_id FROM logistics.picking_line WHERE picking_order_id = ${orderId} ORDER BY picking_line_id FOR NO KEY UPDATE`;
  const issued = await tx.goods_issue_line.findMany({ where: { goods_issue_id: issueId }, select: { lot_id: true } });
  await lockLots(tx, [...lines, ...issued].map((line) => line.lot_id));
}

/**
 * 출고 취소 원천 복원 — 역전기와 같은 tx 에서 실행한다. 출고만 되돌리고 피킹은 그대로 둔다(사용자 결정 2026-12-30): 돌아온 LOT 은
 * 집힌 채라 바로 다시 출고하거나 빼기로 내려놓는다. 지시서가 다시 열리지 않으면 피킹도 푼다 — 남기면 낼 길도 뺄 길도 없이 가용에서 묶인다.
 */
export async function restoreCancelledIssue(tx: Prisma.TransactionClient, issueId: bigint, userId: number | undefined): Promise<void> {
  // PDA 취소는 계정이 없다 — 작업자는 취소 기록(`document_cancellation`)이 진다.
  const by = userId === undefined ? null : BigInt(userId);
  const issue = await tx.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: issueId }, include: ISSUE_LINES });
  if (issue.source_document_type_code !== 'PICKING_ORDER') return;
  const [order] = await tx.$queryRaw<{ picking_order_id: bigint; source_document_type_code: string; source_document_id: bigint; whole_lot: boolean; status_code: string }[]>`
    SELECT picking_order_id, source_document_type_code, source_document_id, whole_lot, status_code FROM logistics.picking_order
     WHERE picking_order_id = ${issue.source_document_id} FOR UPDATE`;
  if (!order || order.source_document_type_code !== 'MATERIAL_ISSUE_REQUEST') return;
  // 전기 전 등록 전표 취소는 피킹/기출고를 변경하지 않는다.
  const ledger = await tx.inventory_transaction.findFirst({ where: { source_document_type_code: 'GOODS_ISSUE', source_document_id: issueId, reversal_of_transaction_id: null } });
  if (!ledger) return;
  const request = await tx.material_issue_request.findUnique({
    where: { material_issue_request_id: order.source_document_id },
    select: { status_code: true, closed_at: true, work_order: { select: { status_code: true } } },
  });
  if (!request) return;
  // 승인 대기 중인 출고도 역전기 전이면 유효하다. 원장 존재/역전기 유무로 판정한다.
  const totals = await tx.$queryRaw<{ id: bigint; qty: Prisma.Decimal }[]>`
    SELECT rl.material_issue_request_line_id AS id, COALESCE(sum(gil.issue_qty) FILTER (WHERE gi.status_code IN ('POSTED','CANCEL_REQUESTED')
      AND EXISTS (SELECT 1 FROM inventory.inventory_transaction it WHERE it.source_document_type_code = 'GOODS_ISSUE' AND it.source_document_id = gi.goods_issue_id
        AND it.reversal_of_transaction_id IS NULL AND NOT EXISTS (SELECT 1 FROM inventory.inventory_transaction rev WHERE rev.reversal_of_transaction_id = it.inventory_transaction_id))),0) AS qty
    FROM logistics.material_issue_request_line rl
    LEFT JOIN logistics.picking_line pl ON pl.material_issue_request_line_id = rl.material_issue_request_line_id
    LEFT JOIN logistics.goods_issue_line gil ON gil.picking_line_id = pl.picking_line_id
    LEFT JOIN logistics.goods_issue gi ON gi.goods_issue_id = gil.goods_issue_id
    WHERE rl.material_issue_request_id = ${order.source_document_id} GROUP BY rl.material_issue_request_line_id`;
  for (const row of totals) await tx.material_issue_request_line.update({ where: { material_issue_request_line_id: row.id }, data: { issued_qty: row.qty } });
  const needs = await tx.material_issue_request_line.count({ where: { material_issue_request_id: order.source_document_id, requested_qty: { gt: 0 } } });
  const remaining = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM logistics.material_issue_request_line WHERE material_issue_request_id = ${order.source_document_id} AND issued_qty < requested_qty`;
  const ended = request.work_order !== null && ENDED_WORK_ORDER.includes(request.work_order.status_code);
  const reopen = !ended && request.closed_at === null && request.status_code !== 'CANCELLED' && needs > 0 && remaining[0].n > 0;
  const otherOpen = order.whole_lot && await tx.picking_order.count({ where: { source_document_type_code: 'MATERIAL_ISSUE_REQUEST', source_document_id: order.source_document_id, picking_order_id: { not: order.picking_order_id }, status_code: 'REGISTERED' } });
  // 배포 전 요청은 배포가 지시서를 새로 낸다 — 여기서 열면 두 장이 된다.
  const kept = reopen && !otherOpen && request.status_code !== 'WAITING';
  await restoreCart(tx, issueId, kept, by);
  if (kept) await pickBalances(tx, await repickMoves(tx, issue.goods_issue_line));
  const ownerOf = new Map((await tx.lot.findMany({
    where: { lot_id: { in: issue.goods_issue_line.map((line) => line.lot_id) }, source_type_code: PICKING_SPLIT_SOURCE }, select: { lot_id: true, source_id: true },
  })).map((bag) => [bag.lot_id, bag.source_id]));
  const grouped = new Map<bigint, typeof issue.goods_issue_line>();
  for (const line of issue.goods_issue_line) {
    if (line.picking_line_id !== null) grouped.set(line.picking_line_id, [...(grouped.get(line.picking_line_id) ?? []), line]);
  }
  const last = await tx.picking_line.aggregate({ where: { picking_order_id: order.picking_order_id }, _max: { line_no: true } });
  let lineNo = last._max.line_no ?? 0;
  for (const [id, pieces] of [...grouped].sort(([a], [b]) => a < b ? -1 : 1)) {
    const line = await tx.picking_line.findUniqueOrThrow({ where: { picking_line_id: id } });
    if (line.picking_order_id !== order.picking_order_id) throw new Error('취소 출고의 피킹 지시가 다릅니다.');
    const qty = pieces.reduce((sum, p) => sum.plus(p.issue_qty), new Prisma.Decimal(0));
    if (line.picked_qty.lt(qty)) throw notRestorable();
    // 피킹을 남기면 이 줄에서 나눈 소포장은 이 줄에 그대로 있다. 출고하면서 나뉜 LOT 만 제 줄로 옮긴다.
    const splits = pieces.filter((p) => p.lot_id !== line.lot_id && !(kept && ownerOf.get(p.lot_id) === id));
    if (kept && splits.length === 0) continue;
    const splitQty = splits.reduce((sum, p) => sum.plus(p.issue_qty), new Prisma.Decimal(0));
    // 계획 전량이 분할되어 돌아오면 원 라인을 첫 반환 LOT으로 전환한다. 계획 0인 라인은 DB가 금지한다.
    const first = line.planned_qty.equals(splitQty) ? splits.shift() : undefined;
    await tx.picking_line.update({ where: { picking_line_id: id }, data: {
      ...(first ? { lot_id: first.lot_id, location_id: first.source_location_id, planned_qty: first.issue_qty } : { planned_qty: { decrement: splitQty } }),
      picked_qty: { decrement: kept ? splitQty.minus(first?.issue_qty ?? 0) : qty }, version_no: { increment: 1 }, updated_by: by,
    } });
    for (const piece of splits) {
      const back = await tx.picking_line.create({ data: {
        picking_order_id: order.picking_order_id, line_no: ++lineNo, item_id: piece.item_id, lot_id: piece.lot_id,
        location_id: piece.source_location_id, planned_qty: piece.issue_qty, picked_qty: kept ? piece.issue_qty : 0, uom_id: piece.uom_id,
        material_issue_request_line_id: line.material_issue_request_line_id, status_code: 'REGISTERED', created_by: by,
      } });
      // 돌아온 봉지는 새 라인의 봉지다 — 출고의 봉지 줄 검사가 봉지의 원천 id 로 피킹 라인을 맞댄다(사용자 결정 2026-12-21).
      await tx.lot.updateMany({
        where: { lot_id: piece.lot_id, source_type_code: PICKING_SPLIT_SOURCE },
        data: { source_id: back.picking_line_id, version_no: { increment: 1 }, updated_by: by, updated_at: new Date() },
      });
    }
  }
  // 돌아온 줄은 다시 집거나(다른 LOT 포함) 지울 수 있어야 한다 — 취소된 출고가 가리키면 「이미 출고에 쓴 줄」로 막힌다.
  await tx.goods_issue_line.updateMany({ where: { goods_issue_id: issueId }, data: { picking_line_id: null } });
  await tx.material_issue_request.update({ where: { material_issue_request_id: order.source_document_id }, data: {
    ...(reopen && request.status_code === 'POSTED' ? { status_code: 'REGISTERED' } : {}),
    version_no: { increment: 1 }, updated_by: by,
  } });
  await tx.picking_order.update({ where: { picking_order_id: order.picking_order_id }, data: {
    ...(reopen ? { status_code: kept ? 'REGISTERED' : 'CANCELLED' } : {}),
    completion_mode_code: null, completed_at: null, completed_by: null, completed_worker_id: null, completed_terminal_id: null,
    version_no: { increment: 1 }, updated_by: by,
  } });
}

/** 원장 줄 — 품질이 다른 두 행에서 나간 LOT 도 나갔던 행을 찾는다. */
const ISSUE_LINES = {
  goods_issue_line: { include: { inventory_transaction_line: { select: {
    from_quality_status_code: true, from_inventory_status_code: true, ownership_type_code: true, owner_partner_id: true,
  } } } },
} satisfies Prisma.goods_issueInclude;
type CancelledIssue = Prisma.goods_issueGetPayload<{ include: typeof ISSUE_LINES }>;

/** 대차를 출고 전으로 되돌린다 — 붙여 둔 라벨로 다시 출고한다(사용자 승인 2026-12-31). 피킹이 풀리면 대차 라벨도 못 쓰게 한다. */
async function restoreCart(tx: Prisma.TransactionClient, issueId: bigint, kept: boolean, by: bigint | null): Promise<void> {
  const cart = await tx.picking_cart.findUnique({ where: { goods_issue_id: issueId }, select: { picking_cart_id: true } });
  if (cart === null) return;
  const now = new Date();
  await tx.picking_cart.update({
    where: { picking_cart_id: cart.picking_cart_id },
    data: { goods_issue_id: null, updated_at: now, updated_by: by, ...(kept ? {} : { voided_at: now, void_reason_code: 'REQUEST_CLOSED' }) },
  });
  if (!kept) await tx.picking_cart_lot.deleteMany({ where: { picking_cart_id: cart.picking_cart_id } });
}

/** 돌아온 LOT 을 나갔던 자리에서 다시 집는다. */
async function repickMoves(tx: Prisma.TransactionClient, lines: CancelledIssue['goods_issue_line']): Promise<PickMove[]> {
  const balances = withoutInTransit(await lockBalancesByLots(tx, lines.map((line) => line.lot_id)));
  return lines.map((line, index) => {
    const from = line.inventory_transaction_line;
    const row = balances.find((one) => one.lotId === line.lot_id && one.locationId === line.source_location_id
      && one.quality_status_code === from?.from_quality_status_code && one.inventory_status_code === from.from_inventory_status_code
      && one.ownership_type_code === from.ownership_type_code && one.owner_partner_id === from.owner_partner_id
      && one.available_qty?.gte(line.issue_qty));
    if (row === undefined) throw notRestorable();
    return {
      dimension: {
        legalEntityId: row.legalEntityId, businessUnitId: row.businessUnitId, plantId: row.plantId, warehouseId: row.warehouseId, locationId: row.locationId,
        itemId: row.itemId, lotId: row.lotId, qualityStatusCode: row.quality_status_code, inventoryStatusCode: row.inventory_status_code,
        ownershipTypeCode: row.ownership_type_code, ownerPartnerId: row.owner_partner_id,
      },
      delta: line.issue_qty, inventoryReservationId: null, field: `lines[${index}].lotId`,
    };
  });
}

const notRestorable = (): ContractException =>
  new ContractException(HttpStatus.CONFLICT, [field('lines', ERROR_CODE.STATE_LOCKED, '피킹 수량을 복원할 수 없습니다.')]);
