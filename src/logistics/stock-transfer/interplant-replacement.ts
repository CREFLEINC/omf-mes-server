import { Prisma } from '@prisma/client';

import { AWAITS_REPLACEMENT } from '../goods-issue/supplier-return-rules';

type Db = Pick<Prisma.TransactionClient, '$queryRaw'>;

const ZERO = new Prisma.Decimal(0);

/** 다시 온 공장간 이동 — 보낸 공장(`fromPlantId`)에서 받는 공장(`toPlantId`)으로 왔다. */
export interface ReplacementTransfer {
  stockTransferId: bigint;
  fromPlantId: bigint;
  toPlantId: bigint;
}

/** 이 이동과 반대 방향으로 나간 공장간 반송 한 건(품목 하나) — 다시 온 물건을 이을 수 있는 상대. */
export interface ReturnTransferCandidate {
  returnStockTransferId: bigint;
  returnStockTransferNo: string;
  shippedAt: Date;
  itemId: bigint;
  returnPlanCode: string | null;
  nonconformanceId: bigint;
  nonconformanceNo: string;
  returnedQty: Prisma.Decimal;
  /** 이 이동에 이어진 수량. */
  thisQty: Prisma.Decimal;
  /** 다른 이동에 이미 이어진 수량. */
  elsewhereQty: Prisma.Decimal;
}

/**
 * 교환품 표시를 쓰기 전에 반대 방향의 반송 전표를 잠근다 — 같은 반송에 두 도착이 함께 이어 반송한 양을 넘기지 않게.
 * ⛔ 다시 온 이동의 전표를 잠근 «뒤»에 부른다(도착 확정 · 표시 수정이 같은 순서다).
 */
export async function lockReturnTransfers(tx: Prisma.TransactionClient, target: ReplacementTransfer): Promise<void> {
  await tx.$queryRaw`
    SELECT rt.stock_transfer_id FROM logistics.stock_transfer rt
     WHERE rt.return_decision_id IS NOT NULL
       AND rt.from_warehouse_id IN (SELECT w.warehouse_id FROM mdm.warehouse w WHERE w.plant_id = ${target.toPlantId})
       AND rt.to_warehouse_id IN (SELECT w.warehouse_id FROM mdm.warehouse w WHERE w.plant_id = ${target.fromPlantId})
     ORDER BY rt.stock_transfer_id FOR UPDATE`;
}

/** 이 이동이 받은 품목 · 단위마다의 수량 — 받지 않은 줄(0)은 세지 않는다. */
export async function receivedByItem(db: Db, stockTransferId: bigint): Promise<Map<bigint, Prisma.Decimal>> {
  const rows = await db.$queryRaw<{ item_id: bigint; qty: Prisma.Decimal }[]>`
    SELECT l.item_id, sum(l.received_qty) AS qty FROM logistics.stock_transfer_line l
     WHERE l.stock_transfer_id = ${stockTransferId} AND l.received_qty > 0 GROUP BY l.item_id`;
  return new Map(rows.map((row) => [row.item_id, new Prisma.Decimal(row.qty)]));
}

/**
 * 오래된 반송부터. 받는 공장이 보낸 공장으로 돌려보낸 반송 가운데 이 이동이 받은 품목 · 단위의 것만이다.
 * 반송이 보낸 공장에 도착했는지는 보지 않는다 — 도착 확정이 늦어도 교환품은 먼저 올 수 있다.
 */
export async function returnTransferCandidatesOf(db: Db, target: ReplacementTransfer): Promise<ReturnTransferCandidate[]> {
  const rows = await db.$queryRaw<{
    stock_transfer_id: bigint; stock_transfer_no: string; shipped_at: Date; item_id: bigint; return_plan_code: string | null;
    nonconformance_id: bigint; nonconformance_no: string; returned_qty: Prisma.Decimal; this_qty: Prisma.Decimal; elsewhere_qty: Prisma.Decimal;
  }[]>`
    SELECT rt.stock_transfer_id, rt.stock_transfer_no, rt.shipped_at, rl.item_id, dd.return_plan_code, nc.nonconformance_id, nc.nonconformance_no,
           sum(rl.shipped_qty) AS returned_qty,
           COALESCE((SELECT sum(r.replaced_qty) FROM logistics.stock_transfer_replacement r
                      WHERE r.return_stock_transfer_id = rt.stock_transfer_id AND r.stock_transfer_id = ${target.stockTransferId}), 0) AS this_qty,
           COALESCE((SELECT sum(r.replaced_qty) FROM logistics.stock_transfer_replacement r
                      WHERE r.return_stock_transfer_id = rt.stock_transfer_id AND r.stock_transfer_id <> ${target.stockTransferId}), 0) AS elsewhere_qty
      FROM logistics.stock_transfer rt
      JOIN mdm.warehouse fw ON fw.warehouse_id = rt.from_warehouse_id AND fw.plant_id = ${target.toPlantId}
      JOIN mdm.warehouse tw ON tw.warehouse_id = rt.to_warehouse_id AND tw.plant_id = ${target.fromPlantId}
      JOIN logistics.stock_transfer_line rl ON rl.stock_transfer_id = rt.stock_transfer_id
      JOIN quality.disposition_decision dd ON dd.disposition_decision_id = rt.return_decision_id
      JOIN quality.nonconformance nc ON nc.nonconformance_id = dd.nonconformance_id
     WHERE rt.shipped_at IS NOT NULL
       AND EXISTS (SELECT 1 FROM logistics.stock_transfer_line l
                    WHERE l.stock_transfer_id = ${target.stockTransferId} AND l.received_qty > 0 AND l.item_id = rl.item_id AND l.uom_id = rl.uom_id)
     GROUP BY rt.stock_transfer_id, rt.stock_transfer_no, rt.shipped_at, rl.item_id, dd.return_plan_code, nc.nonconformance_id, nc.nonconformance_no
     ORDER BY rt.shipped_at, rt.stock_transfer_id`;
  return rows.map((row) => ({
    returnStockTransferId: row.stock_transfer_id, returnStockTransferNo: row.stock_transfer_no, shippedAt: row.shipped_at, itemId: row.item_id,
    returnPlanCode: row.return_plan_code, nonconformanceId: row.nonconformance_id, nonconformanceNo: row.nonconformance_no,
    returnedQty: new Prisma.Decimal(row.returned_qty), thisQty: new Prisma.Decimal(row.this_qty), elsewhereQty: new Prisma.Decimal(row.elsewhere_qty),
  }));
}

/**
 * 공장간 이동의 도착 확정 때 부른다 — 교환 · 재작업으로 반송한 것(`AWAITS_REPLACEMENT`)을 오래된 것부터 찾아, 받은 수량만큼 「지난번 반송의
 * 교환품」으로 표시한다(사용자 결정 2026-12-25). 반송보다 많이 온 양은 표시 없이 평소 이동이다. 표시가 틀리면 사람이 고친다.
 * 표시는 이름표다 — 도착 검사도 ERP 재고이동도 평소대로다.
 * ⛔ 줄의 받은 수량을 적은 «뒤»에 부른다.
 */
export async function linkAwaitingReturnTransfers(tx: Prisma.TransactionClient, target: ReplacementTransfer, by: bigint | null): Promise<void> {
  await lockReturnTransfers(tx, target);
  const left = await receivedByItem(tx, target.stockTransferId);
  for (const row of await returnTransferCandidatesOf(tx, target)) {
    if (row.returnPlanCode === null || !AWAITS_REPLACEMENT.includes(row.returnPlanCode)) continue;
    const room = left.get(row.itemId) ?? ZERO;
    const qty = Prisma.Decimal.min(room, row.returnedQty.minus(row.elsewhereQty).minus(row.thisQty));
    if (qty.lessThanOrEqualTo(0)) continue;
    left.set(row.itemId, room.minus(qty));
    await tx.stock_transfer_replacement.create({
      data: {
        stock_transfer_id: target.stockTransferId, return_stock_transfer_id: row.returnStockTransferId, replaced_qty: qty,
        linked_automatically: true, created_by: by,
      },
    });
  }
}
