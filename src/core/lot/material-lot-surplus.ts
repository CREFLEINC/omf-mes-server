import { Prisma } from '@prisma/client';

import { LotLifecycleService } from './lot-lifecycle.service';
import { PREISSUED_LIFECYCLE, type Tx } from './lot-registry.service';
import { voidMaterialLotsWithin } from './lot-registry-batch';
import { lockMaterialLotPlansWithin } from './material-lot-po-plan';

export interface SurplusLine {
  purchaseOrderLineId: bigint;
  orderedQty: Prisma.Decimal;
  receivedQty: Prisma.Decimal;
}

/** 라인 몫 자동 LOT 중 받은 양에 아직 들어가지 않은 것 — 라인마다 최근 것(`lot_id` 큰 것)부터. */
export interface SurplusLot {
  purchaseOrderLineId: bigint;
  lotId: bigint;
  qty: Prisma.Decimal;
  unprinted: boolean;
}

const ZERO = new Prisma.Decimal(0);

/**
 * 라인마다 넘는 양 = 그 라인 몫 LOT 합 − 남은 양(발주 − 받은 양 · 초과 허용 뺌 — 미리 만들 때와 같은 기준). 넘는 양이 남아 있는 동안
 * 미출력 LOT 을 최근 것부터 고른다 — 넘는 양이 LOT 하나보다 작아도 통째로 고르고, 모자란 양은 다음 「미출력」 조회가 다시 만든다.
 */
export function surplusLotIds(lines: readonly SurplusLine[], lots: readonly SurplusLot[]): bigint[] {
  const picked: bigint[] = [];
  const lotsByLine = new Map<bigint, SurplusLot[]>();
  for (const lot of lots) lotsByLine.set(lot.purchaseOrderLineId, [...(lotsByLine.get(lot.purchaseOrderLineId) ?? []), lot]);
  for (const line of lines) {
    const own = lotsByLine.get(line.purchaseOrderLineId) ?? [];
    const remaining = Prisma.Decimal.max(ZERO, line.orderedQty.minus(line.receivedQty));
    let surplus = own.reduce((sum, lot) => sum.plus(lot.qty), ZERO).minus(remaining);
    for (const lot of own) {
      if (surplus.lessThanOrEqualTo(0)) break;
      if (!lot.unprinted) continue;
      picked.push(lot.lotId);
      surplus = surplus.minus(lot.qty);
    }
  }
  return picked;
}

/**
 * 배정이 늘어난 P/O 라인 몫 미출력 자동 LOT 중 남은 양을 넘는 것을 폐기한다(omf-all-around#494 S-1) — 출력된 라벨은 두고, 받기가
 * `PURCHASE_ORDER_FULLY_RECEIVED` 로 거절한다. (공장·공급사·품목) 자물쇠를 잡아 「미출력」 조회가 옛 받은 양으로 만든 LOT 을 놓치지 않는다.
 * 호출자는 받은 양을 올리고, 마감이면 입하 LOT 을 `RECEIVED` 로 바꾼 «뒤»에 부른다 — 그 입하 LOT 의 LOT 이 몫에서 빠져야 한다.
 */
export async function voidSurplusUnprintedLotsWithin(
  tx: Tx,
  lifecycle: LotLifecycleService,
  combo: { plantId: bigint; supplierId: bigint; itemId: bigint },
  lineIds: readonly bigint[],
  at: Date,
): Promise<bigint[]> {
  const voided = await voidSurplusLotsOfCombosWithin(tx, lifecycle, [{ ...combo, lineIds }], at);
  return [...voided.values()].flat();
}

/** 조합 여럿을 한 번에 — 폐기한 LOT 을 P/O 라인마다 낸다. P/O 라인은 조합 하나에만 속한다. */
export async function voidSurplusLotsOfCombosWithin(
  tx: Tx,
  lifecycle: LotLifecycleService,
  combos: readonly { plantId: bigint; supplierId: bigint; itemId: bigint; lineIds: readonly bigint[] }[],
  at: Date,
): Promise<Map<bigint, bigint[]>> {
  const allocated = combos.filter((combo) => combo.lineIds.length > 0);
  const lineIds = allocated.flatMap((combo) => combo.lineIds);
  if (lineIds.length === 0) return new Map();
  await lockMaterialLotPlansWithin(tx, allocated);
  const ids = Prisma.join(lineIds.map((id) => Prisma.sql`${id}::bigint`));
  const [lines, lots] = await Promise.all([
    tx.$queryRaw<{ purchase_order_line_id: bigint; ordered_qty: Prisma.Decimal; received_qty: Prisma.Decimal }[]>`
      SELECT purchase_order_line_id, ordered_qty, received_qty FROM logistics.purchase_order_line WHERE purchase_order_line_id IN (${ids})`,
    // `planMaterialLotCombosWithin` 의 「받은 양에 아직 들어가지 않은 자동 LOT」과 같은 범위다.
    tx.$queryRaw<{ purchase_order_line_id: bigint; lot_id: bigint; initial_qty: Prisma.Decimal; unprinted: boolean }[]>`
      SELECT p.purchase_order_line_id, l.lot_id, l.initial_qty,
             (l.lifecycle_status_code = ${PREISSUED_LIFECYCLE} AND NOT EXISTS (SELECT 1 FROM app.document_issue_log d
               WHERE d.lot_id = l.lot_id AND d.document_type_code = 'MATERIAL_LOT_LABEL')) AS unprinted
        FROM trace.material_lot_po_plan p
        JOIN trace.lot l ON l.lot_id = p.lot_id
        LEFT JOIN trace.inbound_lot il ON il.inbound_lot_id = l.inbound_lot_id
       WHERE p.purchase_order_line_id IN (${ids})
         AND (l.lifecycle_status_code = ${PREISSUED_LIFECYCLE} OR (l.lifecycle_status_code = 'ACTIVE' AND il.status_code = 'RECEIVING'))
       ORDER BY l.lot_id DESC`,
  ]);
  const picked = surplusLotIds(
    lines.map((row) => ({ purchaseOrderLineId: row.purchase_order_line_id, orderedQty: row.ordered_qty, receivedQty: row.received_qty })),
    lots.map((row) => ({ purchaseOrderLineId: row.purchase_order_line_id, lotId: row.lot_id, qty: row.initial_qty, unprinted: row.unprinted })),
  );
  if (picked.length === 0) return new Map();
  const lineOf = new Map(lots.map((row) => [row.lot_id, row.purchase_order_line_id]));
  const voided = new Map<bigint, bigint[]>();
  for (const { lotId, voided: done } of await voidMaterialLotsWithin(tx, lifecycle, picked, at)) {
    const lineId = lineOf.get(lotId);
    if (done && lineId !== undefined) voided.set(lineId, [...(voided.get(lineId) ?? []), lotId]);
  }
  return voided;
}
