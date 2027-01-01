import { Prisma } from '@prisma/client';

import { InventoryPostingService } from '../../core/inventory-posting';
import { mergeSplitLotWithin } from '../../core/lot/lot-merge';
import { releasePickedLines } from '../../core/material-issue/whole-lot-picks';
import { CartOwner, RenumberedCarts, openCarts, reopenCarts } from './picking-cart';
import { PickingLinePick, PickingPickService } from './picking-pick.service';

type Tx = Prisma.TransactionClient;
type Moments = Pick<PickingLinePick, 'businessDate' | 'occurredAt'>;

export interface CartGather {
  owner: CartOwner;
  warehouseId: bigint;
  pickingOrderNo: string;
  moments: Moments;
  appUserId?: number;
  renumbered: RenumberedCarts;
}

interface Loaded { lot_id: bigint; qty: Prisma.Decimal; picking_line: Prisma.picking_lineGetPayload<object>; splittable: boolean }

/**
 * 덜 찬 대차를 하나만 남긴다(사용자 승인 2027-01-01) — 덜 실린 대차에서 꺼내 더 실린 대차를 채운다. 17 · 6 이면 18 · 5 다.
 * 피킹을 빼서 대차 중간이 비었다가 다시 집을 때 생긴다. 피킹할 때마다 모아야 마감하지 않고 먼저 내보낸 대차도 맞는다.
 * 어느 LOT 을 꺼냈는지는 모른다 — LOT 번호가 큰(대체로 나중에 나눈) 것부터 옮긴 것으로 적는다. 같은 입고 단위 안에서 바뀌는 것은 추적에 문제가 없다.
 * 다 비운 대차 → 그 짐이 옮겨 간 대차를 돌려준다.
 */
export async function gatherCarts(tx: Tx, posting: InventoryPostingService, picks: PickingPickService, input: CartGather): Promise<Map<bigint, bigint>> {
  const emptied = new Map<bigint, bigint>();
  const userId = input.appUserId === undefined ? null : BigInt(input.appUserId);
  for (;;) {
    const partial = (await openCarts(tx, input.owner)).filter((cart) => cart.load.greaterThan(0));
    if (partial.length < 2) return emptied;
    const [target, donor] = [partial[0], partial[partial.length - 1]];
    const { whole, split } = take(await loadedOf(tx, donor.cartId), Prisma.Decimal.min(target.room, donor.load));
    if (whole.length === 0 && split === undefined) return emptied;

    await reopenCarts(tx, [target.cartId, donor.cartId], userId, input.renumbered);
    const now = (cartId: bigint): bigint => input.renumbered.get(cartId) ?? cartId;
    await tx.picking_cart_lot.updateMany({
      where: { picking_cart_id: now(donor.cartId), lot_id: { in: whole.map((lot) => lot.lot_id) } }, data: { picking_cart_id: now(target.cartId) },
    });
    if (whole.reduce((sum, lot) => sum.plus(lot.qty), new Prisma.Decimal(0)).equals(donor.load)) emptied.set(now(donor.cartId), now(target.cartId));
    if (split !== undefined) await repick(tx, posting, picks, input, split);
  }
}

async function loadedOf(tx: Tx, cartId: bigint): Promise<Loaded[]> {
  const rows = await tx.picking_cart_lot.findMany({
    where: { picking_cart_id: cartId }, orderBy: { lot_id: 'desc' },
    include: { picking_line: true, lot: { select: { status_code: true, lot_hold: { where: { released_at: null }, select: { lot_hold_id: true } } } } },
  });
  // 집은 뒤 보류 · 불량이 된 LOT 은 원래 LOT 으로 합치면 그 표시가 사라진다 — 나누지 않는다.
  return rows.map((row) => ({ ...row, splittable: row.lot.status_code === 'NORMAL' && row.lot.lot_hold.length === 0 }));
}

/** `need` 만큼 꺼낼 LOT — 통째로 옮길 것과, 모자란 만큼 나눌 하나. */
function take<T extends { qty: Prisma.Decimal; splittable: boolean }>(lots: readonly T[], need: Prisma.Decimal): { whole: T[]; split: T | undefined } {
  const whole: T[] = [];
  let left = need;
  for (const lot of lots) {
    if (!left.greaterThan(0)) return { whole, split: undefined };
    if (lot.qty.lessThanOrEqualTo(left)) {
      whole.push(lot);
      left = left.minus(lot.qty);
    } else if (lot.splittable) return { whole, split: lot };
  }
  return { whole, split: undefined };
}

/** LOT 을 내려 원래 LOT 으로 합치고 같은 수량을 다시 집는다 — 빈자리가 적은 대차부터 차므로 모자란 만큼만 앞 대차로 가고 나머지는 제 대차로 돌아간다. */
async function repick(tx: Tx, posting: InventoryPostingService, picks: PickingPickService, input: CartGather, lot: Loaded): Promise<void> {
  const line = { ...lot.picking_line, warehouse_id: input.warehouseId, picking_order_no: input.pickingOrderNo };
  await tx.picking_cart_lot.deleteMany({ where: { lot_id: lot.lot_id, picking_line_id: line.picking_line_id } });
  await releasePickedLines(tx, [{
    picking_line_id: line.picking_line_id, item_id: line.item_id, lot_id: lot.lot_id, location_id: line.location_id, warehouse_id: input.warehouseId, picked_qty: lot.qty,
  }]);
  if (lot.lot_id !== line.lot_id) {
    await mergeSplitLotWithin(tx, posting, {
      childLotIds: [lot.lot_id], businessDate: input.moments.businessDate, occurredAt: new Date(input.moments.occurredAt),
      sourceDocumentTypeCode: 'PICKING_LINE', sourceDocumentId: line.picking_line_id,
      // `:unpick-lots` 와 같은 번호 — 소포장은 한 번만 합쳐진다.
      transactionNo: `${input.pickingOrderNo}-L${String(line.line_no)}-M${String(lot.lot_id)}`,
      ...(input.appUserId === undefined ? {} : { createdBy: input.appUserId }),
    });
  }
  await picks.move(tx, line, lot.qty, input.moments, input.appUserId, input.renumbered);
  await tx.picking_line.update({ where: { picking_line_id: line.picking_line_id }, data: { picked_qty: { increment: lot.qty } } });
}
