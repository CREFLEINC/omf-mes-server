import { Prisma } from '@prisma/client';

import { CART_PRINTED, CART_QTY } from '../../core/material-issue/picking-cart';
import { bagPieces } from '../goods-issue/issue-split';

type Tx = Prisma.TransactionClient;

const ZERO = new Prisma.Decimal(0);

/** 대차가 속하는 피킹 지시와 요청 줄 — 한 대차에는 한 요청 줄의 자재만 싣는다. */
export interface CartOwner {
  pickingOrderId: bigint;
  requestLineId: bigint;
}

/** 대차에 실을 조각 하나. `cartId` 가 비면 새 대차다. */
export interface CartPiece {
  cartId: bigint | null;
  qty: Prisma.Decimal;
}

/** 더 실을 수 있는 대차 — 실은 수량과 남은 자리. */
export interface OpenCart {
  cartId: bigint;
  load: Prisma.Decimal;
  room: Prisma.Decimal;
}

/** 번호가 바뀐 대차 — 옛 대차 → 새 대차. 피킹 · 마감 응답의 `changedCarts` 가 된다. */
export type RenumberedCarts = Map<bigint, bigint>;

/**
 * 더 실을 수 있는 대차 — 빈자리가 적은 것부터. 마감했거나 라벨을 찍었어도 출고 전이면 이어 싣는다(사용자 승인 2027-01-01).
 * 대차 행을 잠근다 — 라벨 발행 · 대차 출고도 같은 행을 잠가, 그사이 찍거나 내보낸 것을 모르고 싣지 않는다.
 */
export async function openCarts(tx: Tx, owner: CartOwner): Promise<OpenCart[]> {
  const locked = await tx.$queryRaw<{ picking_cart_id: bigint }[]>`
    SELECT picking_cart_id FROM logistics.picking_cart
     WHERE picking_order_id = ${owner.pickingOrderId} AND material_issue_request_line_id = ${owner.requestLineId}
       AND voided_at IS NULL AND goods_issue_id IS NULL
     ORDER BY picking_cart_id FOR UPDATE`;
  if (locked.length === 0) return [];
  const rows = await tx.$queryRaw<{ picking_cart_id: bigint; load: Prisma.Decimal; room: Prisma.Decimal }[]>`
    SELECT c.picking_cart_id, ${CART_QTY} AS load, c.cart_load_qty - ${CART_QTY} AS room
      FROM logistics.picking_cart c
     WHERE c.picking_cart_id = ANY(${locked.map((row) => row.picking_cart_id)}::bigint[]) AND c.cart_load_qty > ${CART_QTY}
     ORDER BY room, c.cart_no`;
  return rows.map((row) => ({ cartId: row.picking_cart_id, load: new Prisma.Decimal(row.load), room: new Prisma.Decimal(row.room) }));
}

/** 덜 찬 대차의 빈자리부터 채우고 나머지를 새 대차로 나눈다 — 18개 싣는 대차에 11개가 있을 때 25개를 집으면 7 · 18. */
export function cartPieces(qty: Prisma.Decimal, open: readonly { cartId: bigint; room: Prisma.Decimal }[], loadQty: Prisma.Decimal): CartPiece[] {
  const pieces: CartPiece[] = [];
  let left = qty;
  for (const cart of open) {
    if (!left.greaterThan(0)) break;
    const put = Prisma.Decimal.min(left, cart.room);
    pieces.push({ cartId: cart.cartId, qty: put });
    left = left.minus(put);
  }
  return [...pieces, ...bagPieces(left, loadQty).map((put) => ({ cartId: null, qty: put }))];
}

/** 조각마다 대차에 싣는다. 새 대차의 번호는 지시서 안에서 이어진다 — 같은 지시서의 피킹은 줄을 서므로(`lockMaterialPick`) 겹치지 않는다. */
export async function loadCarts(
  tx: Tx, owner: CartOwner, load: { pickingLineId: bigint; loadQty: Prisma.Decimal; createdBy: bigint | null }, pieces: readonly (CartPiece & { lotId: bigint })[],
  renumbered: RenumberedCarts,
): Promise<void> {
  await reopenCarts(tx, pieces.flatMap((piece) => piece.cartId ?? []), load.createdBy, renumbered);
  const made = await newCarts(tx, owner, load, pieces.filter((piece) => piece.cartId === null).length);
  await tx.picking_cart_lot.createMany({
    data: pieces.map((piece) => ({
      picking_cart_id: piece.cartId === null ? (made.shift() as bigint) : renumbered.get(piece.cartId) ?? piece.cartId, lot_id: piece.lotId, picking_line_id: load.pickingLineId, qty: piece.qty,
    })),
  });
}

/** 실은 것이 바뀔 대차의 마감을 풀고, 라벨을 찍은 대차는 라벨의 수량이 틀려지므로 못 쓰게 하고 새 번호로 옮긴다. 호출자가 대차 행을 잠갔다. */
export async function reopenCarts(tx: Tx, cartIds: readonly bigint[], userId: bigint | null, renumbered: RenumberedCarts): Promise<void> {
  if (cartIds.length === 0) return;
  const carts = await tx.$queryRaw<(CartRow & { printed: boolean })[]>`
    SELECT c.picking_cart_id, c.picking_order_id, c.material_issue_request_line_id, c.cart_load_qty, ${CART_PRINTED} AS printed
      FROM logistics.picking_cart c WHERE c.picking_cart_id = ANY(${[...cartIds]}::bigint[]) ORDER BY c.cart_no`;
  const stamp = { updated_by: userId, updated_at: new Date() };
  await tx.picking_cart.updateMany({ where: { picking_cart_id: { in: carts.filter((cart) => !cart.printed).map((cart) => cart.picking_cart_id) } }, data: { closed_at: null, ...stamp } });
  for (const cart of carts.filter((row) => row.printed)) {
    renumbered.set(cart.picking_cart_id, await replaceCart(tx, cart, 'RELOADED', userId));
  }
}

interface CartRow { picking_cart_id: bigint; picking_order_id: bigint; material_issue_request_line_id: bigint; cart_load_qty: Prisma.Decimal }

/** 라벨을 못 쓰게 하고 실은 것을 새 번호의 대차로 옮긴다. */
async function replaceCart(tx: Tx, cart: CartRow, reason: 'UNPICKED' | 'RELOADED', userId: bigint | null): Promise<bigint> {
  await voidCart(tx, cart.picking_cart_id, reason, userId);
  const owner = { pickingOrderId: cart.picking_order_id, requestLineId: cart.material_issue_request_line_id };
  const [moved] = await newCarts(tx, owner, { loadQty: cart.cart_load_qty, createdBy: userId }, 1);
  await tx.picking_cart_lot.updateMany({ where: { picking_cart_id: cart.picking_cart_id }, data: { picking_cart_id: moved } });
  return moved;
}

async function voidCart(tx: Tx, cartId: bigint, reason: 'UNPICKED' | 'RELOADED', userId: bigint | null): Promise<void> {
  const now = new Date();
  await tx.picking_cart.update({ where: { picking_cart_id: cartId }, data: { voided_at: now, void_reason_code: reason, updated_by: userId, updated_at: now } });
}

async function newCarts(
  tx: Tx, owner: CartOwner, load: { loadQty: Prisma.Decimal; createdBy: bigint | null }, count: number,
): Promise<bigint[]> {
  if (count === 0) return [];
  const last = await tx.picking_cart.aggregate({ where: { picking_order_id: owner.pickingOrderId }, _max: { cart_no: true } });
  const made = await tx.picking_cart.createManyAndReturn({
    data: Array.from({ length: count }, (_, index) => ({
      picking_order_id: owner.pickingOrderId, material_issue_request_line_id: owner.requestLineId, cart_no: (last._max.cart_no ?? 0) + index + 1,
      cart_load_qty: load.loadQty, created_by: load.createdBy, updated_by: load.createdBy,
    })),
    select: { picking_cart_id: true, cart_no: true },
  });
  return made.sort((a, b) => a.cart_no - b.cart_no).map((row) => row.picking_cart_id);
}

/**
 * 피킹에서 뺀 LOT 을 대차에서 내린다. 라벨을 찍기 전이면 그 대차를 다시 채울 수 있게 열어 두고, 찍은 뒤면 라벨의 수량이 실물과
 * 달라지므로 그 대차를 못 쓰게 하고 남은 LOT 을 새 대차로 옮긴다.
 * 같은 요청 줄의 안 나간 대차는 모두 마감을 푼다(사용자 승인 2027-01-01) — 다시 채우기 전에 덜 찬 대차가 먼저 나가면 덜 찬 대차가 둘이 된다.
 */
export async function unloadCarts(tx: Tx, pickingLineId: bigint, lotIds: readonly bigint[], userId: bigint | null): Promise<void> {
  const ofLine = await tx.$queryRaw<(CartRow & { unloaded: boolean })[]>`
    SELECT c.picking_cart_id, c.picking_order_id, c.material_issue_request_line_id, c.cart_load_qty, EXISTS (
       SELECT 1 FROM logistics.picking_cart_lot l
        WHERE l.picking_cart_id = c.picking_cart_id AND l.picking_line_id = ${pickingLineId} AND l.lot_id = ANY(${[...lotIds]}::bigint[])) AS unloaded
      FROM logistics.picking_cart c
      JOIN logistics.picking_line pl ON pl.picking_order_id = c.picking_order_id AND pl.material_issue_request_line_id = c.material_issue_request_line_id
     WHERE pl.picking_line_id = ${pickingLineId} AND c.voided_at IS NULL AND c.goods_issue_id IS NULL
     ORDER BY c.picking_cart_id FOR UPDATE OF c`;
  const carts = ofLine.filter((cart) => cart.unloaded);
  await tx.picking_cart.updateMany({
    where: { picking_cart_id: { in: ofLine.map((cart) => cart.picking_cart_id) }, closed_at: { not: null } },
    data: { closed_at: null, updated_by: userId, updated_at: new Date() },
  });
  if (carts.length === 0) return;
  const cartIds = carts.map((cart) => cart.picking_cart_id);
  const printed = await tx.$queryRaw<{ picking_cart_id: bigint }[]>`
    SELECT c.picking_cart_id FROM logistics.picking_cart c WHERE c.picking_cart_id = ANY(${cartIds}::bigint[]) AND ${CART_PRINTED}`;
  const isPrinted = new Set(printed.map((row) => row.picking_cart_id));
  await tx.picking_cart_lot.deleteMany({ where: { picking_cart_id: { in: cartIds }, picking_line_id: pickingLineId, lot_id: { in: [...lotIds] } } });
  await tx.picking_cart.updateMany({ where: { picking_cart_id: { in: cartIds.filter((id) => !isPrinted.has(id)) } }, data: { updated_by: userId, updated_at: new Date() } });
  for (const cart of carts.filter((row) => isPrinted.has(row.picking_cart_id))) {
    const left = await tx.picking_cart_lot.aggregate({ where: { picking_cart_id: cart.picking_cart_id }, _sum: { qty: true } });
    if ((left._sum.qty ?? ZERO).greaterThan(0)) await replaceCart(tx, cart, 'UNPICKED', userId);
    else await voidCart(tx, cart.picking_cart_id, 'UNPICKED', userId);
  }
}

/** 피킹 · 마감 응답의 `changedCarts` — 옛 라벨을 떼고 새 라벨을 붙일 대차. */
export interface ChangedCart {
  oldCartNo: number;
  newCartNo: number;
  qty: number;
}

export async function changedCarts(tx: Tx, renumbered: RenumberedCarts): Promise<ChangedCart[]> {
  if (renumbered.size === 0) return [];
  const rows = await tx.$queryRaw<{ picking_cart_id: bigint; cart_no: number; qty: Prisma.Decimal }[]>`
    SELECT c.picking_cart_id, c.cart_no, ${CART_QTY} AS qty FROM logistics.picking_cart c
     WHERE c.picking_cart_id = ANY(${[...renumbered].flat()}::bigint[])`;
  const cartOf = new Map(rows.map((row) => [row.picking_cart_id, row]));
  return [...renumbered].map(([from, to]) => {
    const [old, moved] = [from, to].map((id) => cartOf.get(id) as (typeof rows)[number]);
    return { oldCartNo: old.cart_no, newCartNo: moved.cart_no, qty: Number(moved.qty) };
  }).sort((a, b) => a.oldCartNo - b.oldCartNo);
}
