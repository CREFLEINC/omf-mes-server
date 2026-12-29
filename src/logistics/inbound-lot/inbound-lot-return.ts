import { Prisma } from '@prisma/client';

import { recordInboundLotEvent } from './inbound-lot-event';
import { withoutPoQtyByInboundLot } from './inbound-lot-replacement';
import { byOrderAge } from './po-auto-allocate';

type Db = Pick<Prisma.TransactionClient, '$queryRaw'>;

const NEW_FLOW = 'ON_FINALIZE';
const FINALIZED = 'FINALIZED';
const ZERO = new Prisma.Decimal(0);

/**
 * 입하 LOT 마다 반품 처분으로 공급사에 돌려보낸 수량(사용자 결정 2026-12-25). 수입검사에서 불합격해 불량창고로 받았다가 나간 양이라
 * ERP 구매입고로 가지 않는다(`erpReceiptLinesOfInboundLot`) — 그래서 이 수량만큼은 P/O 배정에서 뺀다.
 * - 새 흐름 입하 LOT 만 센다. 이전 데이터는 입고마다 ERP 로 보내 배정을 손대지 않는다.
 * - 다른 공장에서 돌아온 불량의 반품은 세지 않는다 — 그 자재는 입고 마감을 마치고 넘어갔다 온 것이라 ERP 에 이미 올라갔다.
 * - 취소를 요청한 반품 출고는 아직 나가 있는 것이다.
 */
export async function returnedQtyByInboundLot(db: Db, inboundLotIds: readonly bigint[]): Promise<Map<bigint, Prisma.Decimal>> {
  if (inboundLotIds.length === 0) return new Map();
  const rows = await db.$queryRaw<{ inbound_lot_id: bigint; qty: Prisma.Decimal }[]>`
    SELECT l.inbound_lot_id, sum(gl.issue_qty) AS qty
      FROM logistics.goods_issue gi
      JOIN logistics.goods_issue_line gl ON gl.goods_issue_id = gi.goods_issue_id
      JOIN trace.lot l ON l.lot_id = gl.lot_id
      JOIN trace.inbound_lot il ON il.inbound_lot_id = l.inbound_lot_id AND il.erp_send_mode_code = ${NEW_FLOW}
      JOIN quality.disposition_decision d ON d.disposition_decision_id = gi.source_document_id
      JOIN quality.nonconformance nc ON nc.nonconformance_id = d.nonconformance_id AND nc.return_stock_transfer_id IS NULL
     WHERE gi.issue_type_code = 'SUPPLIER_RETURN' AND gi.source_document_type_code = 'DISPOSITION_DECISION'
       AND gi.status_code IN ('POSTED', 'CANCEL_REQUESTED')
       AND l.inbound_lot_id IN (${Prisma.join(inboundLotIds)})
     GROUP BY l.inbound_lot_id`;
  return new Map(rows.map((row) => [row.inbound_lot_id, new Prisma.Decimal(row.qty)]));
}

/**
 * P/O 에 배정하지 못하는 수량 둘 — 반품해 나간 수량과 P/O 없이 받는 교환 수량. 「P/O 없음」 · 배정 수정 한도 · 반품 때 줄일 양이 모두
 * 「입하 수량 − 이 둘」을 기준으로 한다.
 */
export async function unallocatableQtyOf(db: Db, inboundLotId: bigint): Promise<{ returned: Prisma.Decimal; withoutPo: Prisma.Decimal; total: Prisma.Decimal }> {
  const returned = (await returnedQtyByInboundLot(db, [inboundLotId])).get(inboundLotId) ?? ZERO;
  const withoutPo = (await withoutPoQtyByInboundLot(db, [inboundLotId])).get(inboundLotId) ?? ZERO;
  return { returned, withoutPo, total: returned.plus(withoutPo) };
}

/** P/O 에 배정할 수 있는데 안 한 수량 — 행의 `unallocatedQty` 가 0 보다 큰 입하 LOT 만 담는다. 반품 · 교환은 빼기만 하므로 배정이 덜 된 것만 마저 센다. */
export async function unallocatedQtyByInboundLot(
  db: Db & Pick<Prisma.TransactionClient, 'inbound_lot'>, where: Prisma.inbound_lotWhereInput,
): Promise<Map<bigint, Prisma.Decimal>> {
  const candidates = await db.inbound_lot.findMany({
    where,
    select: { inbound_lot_id: true, inbound_receipt_line: { select: { received_qty: true, inbound_receipt_po_allocation: { select: { allocated_qty: true } } } } },
  });
  const left = candidates
    .map(({ inbound_lot_id: id, inbound_receipt_line: line }) => ({
      id, qty: line.inbound_receipt_po_allocation.reduce((qty, allocation) => qty.minus(allocation.allocated_qty), line.received_qty),
    }))
    .filter(({ qty }) => qty.greaterThan(0));
  const ids = left.map(({ id }) => id);
  const [returned, withoutPo] = await Promise.all([returnedQtyByInboundLot(db, ids), withoutPoQtyByInboundLot(db, ids)]);
  return new Map(left
    .map(({ id, qty }): [bigint, Prisma.Decimal] => [id, qty.minus(returned.get(id) ?? ZERO).minus(withoutPo.get(id) ?? ZERO)])
    .filter(([, qty]) => qty.greaterThan(0)));
}

export interface ReleaseForReturnInput {
  goodsIssueId: bigint;
  lotIds: readonly bigint[];
  appUserId: number | undefined;
  at: Date;
}

/**
 * 반품 처분의 공급사 반품 출고가 전기된 «뒤» 부른다 — 반품한 만큼 P/O 배정을 줄여 발주의 받은 수량을 되돌린다(사용자 결정 2026-12-25).
 * 그래야 다시 들어온 교환품이 평소 입하처럼 같은 P/O 에 배정되고 ERP 구매입고로 간다.
 * - 배정 합이 「입하 수량 − 반품 수량」을 넘는 만큼만 줄인다. 처음부터 「P/O 없음」이던 몫이 나간 것이면 줄일 것이 없다.
 * - 최근 발주부터 줄인다 — 구매입고가 오래된 발주부터 채우므로(`sharesByOrderAge`) ERP 로 갈 행은 그대로다.
 * - 줄인 만큼 `supplier_return_po_release` 에 남긴다. 반품 출고를 취소하면 그 행대로 되돌린다.
 * 이전 데이터 · 돌아온 불량의 반품은 `returnedQtyByInboundLot` 이 세지 않아 줄일 것이 없다. 최종 마감은 불량창고 재고가 다 나간
 * 뒤에만 되므로(`inbound-lot-finalizable.ts`) 최종 마감한 입하 LOT 의 배정이 여기서 바뀌는 일도 없다.
 */
export async function releaseAllocationForReturn(tx: Prisma.TransactionClient, input: ReleaseForReturnInput): Promise<void> {
  const lots = await tx.lot.findMany({ where: { lot_id: { in: [...input.lotIds] }, inbound_lot_id: { not: null } }, select: { inbound_lot_id: true } });
  const inboundLotIds = [...new Set(lots.map((lot) => lot.inbound_lot_id as bigint))].sort((a, b) => (a < b ? -1 : 1));
  const by = input.appUserId === undefined ? null : BigInt(input.appUserId);
  for (const inboundLotId of inboundLotIds) {
    const [locked] = await tx.$queryRaw<{ inbound_receipt_line_id: bigint }[]>`
      SELECT inbound_receipt_line_id FROM trace.inbound_lot WHERE inbound_lot_id = ${inboundLotId} FOR UPDATE`;
    // 발주의 받은 수량을 쓰는 모든 경로처럼 부모 P/O 를 먼저 잠근다.
    await tx.$queryRaw`
      SELECT po.purchase_order_id FROM logistics.purchase_order po
       WHERE po.purchase_order_id IN (SELECT pl.purchase_order_id FROM logistics.inbound_receipt_po_allocation a
                                        JOIN logistics.purchase_order_line pl ON pl.purchase_order_line_id = a.purchase_order_line_id
                                       WHERE a.inbound_receipt_line_id = ${locked.inbound_receipt_line_id})
       ORDER BY po.purchase_order_id FOR UPDATE`;
    const line = await tx.inbound_receipt_line.findUniqueOrThrow({
      where: { inbound_receipt_line_id: locked.inbound_receipt_line_id },
      select: {
        received_qty: true,
        inbound_receipt_po_allocation: {
          select: {
            inbound_receipt_po_allocation_id: true, purchase_order_line_id: true, allocated_qty: true,
            purchase_order_line: { select: { line_no: true, purchase_order: { select: { order_date: true, purchase_order_no: true } } } },
          },
        },
      },
    });
    const allocated = line.inbound_receipt_po_allocation.reduce((sum, row) => sum.plus(row.allocated_qty), ZERO);
    let excess = allocated.minus(line.received_qty.minus((await unallocatableQtyOf(tx, inboundLotId)).total));
    if (excess.lessThanOrEqualTo(0)) continue;

    const newestFirst = line.inbound_receipt_po_allocation
      .map((row) => ({
        row, orderDate: row.purchase_order_line.purchase_order.order_date.toISOString().slice(0, 10),
        purchaseOrderNo: row.purchase_order_line.purchase_order.purchase_order_no, lineNo: row.purchase_order_line.line_no,
      }))
      .sort(byOrderAge).reverse();
    const released: { purchaseOrderLineId: string; qty: string }[] = [];
    for (const { row } of newestFirst) {
      if (excess.lessThanOrEqualTo(0)) break;
      const qty = Prisma.Decimal.min(excess, row.allocated_qty);
      excess = excess.minus(qty);
      if (qty.equals(row.allocated_qty)) {
        await tx.inbound_receipt_po_allocation.delete({ where: { inbound_receipt_po_allocation_id: row.inbound_receipt_po_allocation_id } });
      } else {
        await tx.inbound_receipt_po_allocation.update({
          where: { inbound_receipt_po_allocation_id: row.inbound_receipt_po_allocation_id },
          data: { allocated_qty: { decrement: qty }, updated_by: by, version_no: { increment: 1 } },
        });
      }
      await tx.purchase_order_line.update({ where: { purchase_order_line_id: row.purchase_order_line_id }, data: { received_qty: { decrement: qty }, updated_by: by } });
      await tx.supplier_return_po_release.create({
        data: {
          goods_issue_id: input.goodsIssueId, inbound_receipt_line_id: locked.inbound_receipt_line_id,
          purchase_order_line_id: row.purchase_order_line_id, released_qty: qty, created_by: by,
        },
      });
      released.push({ purchaseOrderLineId: String(row.purchase_order_line_id), qty: qty.toString() });
    }
    // 배정이 바뀌었다 — 입고 마감 화면(W-01-16)이 들고 있던 판 번호는 낡았다.
    await tx.inbound_lot.update({ where: { inbound_lot_id: inboundLotId }, data: { version_no: { increment: 1 }, updated_by: by } });
    await recordInboundLotEvent(tx, inboundLotId, 'RETURN_RELEASED', input.appUserId === undefined ? null : { appUserId: input.appUserId }, {
      goodsIssueId: String(input.goodsIssueId), released,
    }, input.at);
  }
}

/**
 * 반품 출고를 취소한 «뒤» 부른다 — 그 출고가 줄인 P/O 배정을 `supplier_return_po_release` 대로 되돌리고 그 행을 지운다.
 * - 발주 줄에 들어갈 자리(발주 + 초과 허용 − 받은 수량)만큼만 되돌린다. 그사이 다른 입하가 자리를 채웠으면 못 들어간 양은
 *   「P/O 없음」으로 남는다 — 입고 마감 화면에서 사람이 정한다.
 * - 최종 마감한 입하 LOT 의 배정은 건드리지 않는다(R-24). ERP 로 간 수량은 반품을 뺀 양이라 발주의 받은 수량도 그대로가 맞다.
 */
export async function restoreAllocationForCancelledReturn(
  tx: Prisma.TransactionClient, input: { goodsIssueId: bigint; appUserId: number | undefined; at: Date },
): Promise<void> {
  const releases = await tx.supplier_return_po_release.findMany({
    where: { goods_issue_id: input.goodsIssueId }, orderBy: { supplier_return_po_release_id: 'asc' },
  });
  if (releases.length === 0) return;
  const by = input.appUserId === undefined ? null : BigInt(input.appUserId);
  const lineIds = [...new Set(releases.map((row) => row.inbound_receipt_line_id))].sort((a, b) => (a < b ? -1 : 1));
  for (const lineId of lineIds) {
    const [locked] = await tx.$queryRaw<{ inbound_lot_id: bigint; status_code: string }[]>`
      SELECT inbound_lot_id, status_code FROM trace.inbound_lot WHERE inbound_receipt_line_id = ${lineId} FOR UPDATE`;
    if (locked.status_code === FINALIZED) continue;
    const own = releases.filter((row) => row.inbound_receipt_line_id === lineId);
    await tx.$queryRaw`
      SELECT po.purchase_order_id FROM logistics.purchase_order po
       WHERE po.purchase_order_id IN (SELECT pl.purchase_order_id FROM logistics.purchase_order_line pl
                                       WHERE pl.purchase_order_line_id IN (${Prisma.join(own.map((row) => row.purchase_order_line_id))}))
       ORDER BY po.purchase_order_id FOR UPDATE`;
    const restored: { purchaseOrderLineId: string; qty: string }[] = [];
    for (const release of own) {
      const orderLine = await tx.purchase_order_line.findUniqueOrThrow({
        where: { purchase_order_line_id: release.purchase_order_line_id }, select: { ordered_qty: true, tolerance_over_qty: true, received_qty: true },
      });
      const room = Prisma.Decimal.max(ZERO, orderLine.ordered_qty.plus(orderLine.tolerance_over_qty).minus(orderLine.received_qty));
      const qty = Prisma.Decimal.min(release.released_qty, room);
      if (qty.lessThanOrEqualTo(0)) continue;
      const existing = await tx.inbound_receipt_po_allocation.findFirst({
        where: { inbound_receipt_line_id: lineId, purchase_order_line_id: release.purchase_order_line_id }, select: { inbound_receipt_po_allocation_id: true },
      });
      if (existing === null) {
        await tx.inbound_receipt_po_allocation.create({
          data: { inbound_receipt_line_id: lineId, purchase_order_line_id: release.purchase_order_line_id, allocated_qty: qty, created_by: by, updated_by: by },
        });
      } else {
        await tx.inbound_receipt_po_allocation.update({
          where: { inbound_receipt_po_allocation_id: existing.inbound_receipt_po_allocation_id },
          data: { allocated_qty: { increment: qty }, updated_by: by, version_no: { increment: 1 } },
        });
      }
      await tx.purchase_order_line.update({ where: { purchase_order_line_id: release.purchase_order_line_id }, data: { received_qty: { increment: qty }, updated_by: by } });
      restored.push({ purchaseOrderLineId: String(release.purchase_order_line_id), qty: qty.toString() });
    }
    await tx.inbound_lot.update({ where: { inbound_lot_id: locked.inbound_lot_id }, data: { version_no: { increment: 1 }, updated_by: by } });
    await recordInboundLotEvent(tx, locked.inbound_lot_id, 'RETURN_RESTORED', input.appUserId === undefined ? null : { appUserId: input.appUserId }, {
      goodsIssueId: String(input.goodsIssueId), restored,
    }, input.at);
  }
  await tx.supplier_return_po_release.deleteMany({ where: { goods_issue_id: input.goodsIssueId } });
}
