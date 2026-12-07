import { Prisma } from '@prisma/client';

import { LockedLot, LotHoldActor, LotHoldService } from '../../core/lot';
import { InventoryWriteActor } from '../inventory-write-actor';

/** 재고 조정 반영으로 수량 지정 보류를 남은 재고까지 줄일 때의 해제 사유(LOT_HOLD_RELEASE_REASON). */
export const HOLD_TRIM_REASON = 'STOCK_ADJUSTED';

/**
 * 조정 반영 전에 줄어들 LOT 중 열린 수량 지정 보류가 있는 LOT 을 잠근다(omf-all-around#451).
 * ⭐ `postAdjustment`(재고 잔액 `FOR UPDATE`) **전에** 부른다 — 재고 복원 반영과 같은 LOT → 잔액 순서로
 * 잠가야 같은 LOT 에 둘이 겹칠 때 교착이 나지 않는다. 대상이 없으면 아무것도 잠그지 않는다.
 */
export async function lockHeldLots(
  tx: Prisma.TransactionClient,
  holds: LotHoldService,
  reducedLotIds: bigint[],
): Promise<LockedLot[]> {
  const lotIds = [...new Set(reducedLotIds)];
  if (lotIds.length === 0) return [];
  const candidates = await tx.lot_hold.findMany({
    where: { lot_id: { in: lotIds }, released_at: null, hold_qty: { not: null } },
    select: { lot_id: true },
  });
  if (candidates.length === 0) return [];
  return holds.lockLotsWithin(tx, [...new Set(candidates.map((row) => row.lot_id))]);
}

/**
 * 조정 반영(같은 트랜잭션)으로 LOT 재고가 수량 지정 보류의 합보다 적어졌으면, 넘친 만큼 보류를 줄인다(omf-all-around#451).
 * 품질 보류의 부분 해제와 같은 길(`releaseWithin` — 원 행을 닫고 잔량 행을 세운다)이라 이력이 그대로 남는다.
 * `locked` 는 반영 전에 `lockHeldLots` 로 잠근 LOT 이다 — 여기서는 새로 잠그지 않는다.
 *
 * - 전량 보류(`hold_qty IS NULL`)는 건드리지 않는다.
 * - 나중에 건 보류부터 줄인다 — 오래된 보류의 근거(검사 · 처분)를 먼저 지우지 않는다.
 * - 보류는 LOT 단위라 재고도 그 LOT 의 모든 위치 보유를 보류 단위로 더해 견준다.
 * - 남은 재고가 0 이하면 줄이지 않는다 — 0 으로 줄이면 열린 보류가 모두 닫혀 LOT 이 보류 상태로 갇힌다.
 *   남은 재고가 있으면 넘친 양이 보류 합보다 작아 열린 보류가 늘 하나 이상 남는다(LOT 상태는 옮기지 않는다).
 */
export async function trimPartialHolds(
  tx: Prisma.TransactionClient,
  holds: LotHoldService,
  locked: LockedLot[],
  actor: InventoryWriteActor,
): Promise<void> {
  if (locked.length === 0) return;
  // 잠근 뒤 다시 읽는다 — 잠그기 전 품질 쪽이 풀거나 걸었을 수 있다.
  const open = await tx.lot_hold.findMany({
    where: { lot_id: { in: locked.map((lot) => lot.lot_id) }, released_at: null, hold_qty: { not: null } },
    orderBy: [{ held_at: 'desc' }, { lot_hold_id: 'desc' }],
  });
  const holdActor: LotHoldActor = actor.appUserId === undefined
    ? { workerId: actor.workerId, at: new Date() }
    : { by: BigInt(actor.appUserId), at: new Date() };
  for (const group of groupByLotUom(open)) {
    const onHand = await onHandOf(tx, group.lotId, group.uomId);
    if (!onHand.greaterThan(0)) continue;
    let excess = group.rows.reduce((sum, row) => sum.plus(row.hold_qty ?? 0), new Prisma.Decimal(0)).minus(onHand);
    for (const row of group.rows) {
      if (!excess.greaterThan(0)) break;
      const holdQty = row.hold_qty ?? new Prisma.Decimal(0);
      const cut = Prisma.Decimal.min(excess, holdQty);
      await holds.releaseWithin(
        tx,
        locked,
        { lotId: row.lot_id, lotHoldIds: [row.lot_hold_id] },
        { releaseReasonCode: HOLD_TRIM_REASON, releaseQty: cut },
        holdActor,
      );
      excess = excess.minus(cut);
    }
  }
}

type OpenHold = Prisma.lot_holdGetPayload<object>;

/** LOT · 단위별로 묶는다 — 묶음 안의 순서(나중에 건 것부터)는 그대로. */
function groupByLotUom(rows: OpenHold[]): { lotId: bigint; uomId: bigint | null; rows: OpenHold[] }[] {
  const groups = new Map<string, { lotId: bigint; uomId: bigint | null; rows: OpenHold[] }>();
  for (const row of rows) {
    const key = `${row.lot_id}:${String(row.uom_id)}`;
    const group = groups.get(key) ?? { lotId: row.lot_id, uomId: row.uom_id, rows: [] };
    group.rows.push(row);
    groups.set(key, group);
  }
  return [...groups.values()];
}

async function onHandOf(tx: Prisma.TransactionClient, lotId: bigint, uomId: bigint | null): Promise<Prisma.Decimal> {
  const sum = await tx.inventory_balance.aggregate({
    _sum: { on_hand_qty: true },
    where: { lot_id: lotId, ...(uomId === null ? {} : { uom_id: uomId }) },
  });
  return sum._sum.on_hand_qty ?? new Prisma.Decimal(0);
}
