import { Prisma } from '@prisma/client';

import { PICKING_CART_TARGET } from '../../core/material-issue/picking-cart';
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

/** 더 실을 수 있는 대차와 남은 자리. 대차 행을 잠근다 — 라벨 발행도 같은 행을 잠가, 라벨을 찍은 대차에 더 싣지 않는다. */
export async function openCarts(tx: Tx, owner: CartOwner): Promise<{ cartId: bigint; room: Prisma.Decimal }[]> {
  const locked = await tx.$queryRaw<{ picking_cart_id: bigint }[]>`
    SELECT picking_cart_id FROM logistics.picking_cart
     WHERE picking_order_id = ${owner.pickingOrderId} AND material_issue_request_line_id = ${owner.requestLineId}
       AND voided_at IS NULL AND closed_at IS NULL AND goods_issue_id IS NULL
     ORDER BY cart_no FOR UPDATE`;
  if (locked.length === 0) return [];
  // 잠근 뒤에 다시 읽는다 — 기다리는 동안 다른 요청이 라벨을 찍었을 수 있다.
  const rows = await tx.$queryRaw<{ picking_cart_id: bigint; room: Prisma.Decimal }[]>`
    SELECT c.picking_cart_id, c.cart_load_qty - COALESCE(SUM(l.qty), 0) AS room
      FROM logistics.picking_cart c LEFT JOIN logistics.picking_cart_lot l ON l.picking_cart_id = c.picking_cart_id
     WHERE c.picking_cart_id = ANY(${locked.map((row) => row.picking_cart_id)}::bigint[]) AND NOT ${CART_PRINTED}
     GROUP BY c.picking_cart_id
    HAVING c.cart_load_qty > COALESCE(SUM(l.qty), 0)
     ORDER BY c.cart_no`;
  return rows.map((row) => ({ cartId: row.picking_cart_id, room: new Prisma.Decimal(row.room) }));
}

/** 라벨을 찍은 대차(별칭 `c`) — 실패로 보고된 인쇄는 뺀다. */
export const CART_PRINTED = Prisma.sql`EXISTS (
  SELECT 1 FROM app.document_issue_log d
   WHERE d.target_type_code = ${PICKING_CART_TARGET} AND d.target_id = c.picking_cart_id AND d.print_outcome_code IS DISTINCT FROM 'FAILED')`;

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
): Promise<void> {
  const fresh = pieces.filter((piece) => piece.cartId === null).length;
  const made = await newCarts(tx, owner, load, fresh);
  await tx.picking_cart_lot.createMany({
    data: pieces.map((piece) => ({
      picking_cart_id: piece.cartId ?? (made.shift() as bigint), lot_id: piece.lotId, picking_line_id: load.pickingLineId, qty: piece.qty,
    })),
  });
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
 */
export async function unloadCarts(tx: Tx, pickingLineId: bigint, lotIds: readonly bigint[], userId: bigint | null): Promise<void> {
  const carts = await tx.$queryRaw<{ picking_cart_id: bigint; picking_order_id: bigint; material_issue_request_line_id: bigint; cart_load_qty: Prisma.Decimal }[]>`
    SELECT c.picking_cart_id, c.picking_order_id, c.material_issue_request_line_id, c.cart_load_qty FROM logistics.picking_cart c
     WHERE c.voided_at IS NULL AND c.goods_issue_id IS NULL AND EXISTS (
       SELECT 1 FROM logistics.picking_cart_lot l
        WHERE l.picking_cart_id = c.picking_cart_id AND l.picking_line_id = ${pickingLineId} AND l.lot_id = ANY(${[...lotIds]}::bigint[]))
     ORDER BY c.cart_no FOR UPDATE`;
  if (carts.length === 0) return;
  const cartIds = carts.map((cart) => cart.picking_cart_id);
  const printed = await tx.$queryRaw<{ picking_cart_id: bigint }[]>`
    SELECT c.picking_cart_id FROM logistics.picking_cart c WHERE c.picking_cart_id = ANY(${cartIds}::bigint[]) AND ${CART_PRINTED}`;
  const isPrinted = new Set(printed.map((row) => row.picking_cart_id));
  await tx.picking_cart_lot.deleteMany({ where: { picking_cart_id: { in: cartIds }, picking_line_id: pickingLineId, lot_id: { in: [...lotIds] } } });
  const stamp = { updated_by: userId, updated_at: new Date() };
  await tx.picking_cart.updateMany({ where: { picking_cart_id: { in: cartIds.filter((id) => !isPrinted.has(id)) } }, data: { closed_at: null, ...stamp } });
  for (const cart of carts.filter((row) => isPrinted.has(row.picking_cart_id))) {
    const left = await tx.picking_cart_lot.aggregate({ where: { picking_cart_id: cart.picking_cart_id }, _sum: { qty: true } });
    await tx.picking_cart.update({ where: { picking_cart_id: cart.picking_cart_id }, data: { voided_at: new Date(), void_reason_code: 'UNPICKED', ...stamp } });
    if (!(left._sum.qty ?? ZERO).greaterThan(0)) continue;
    const owner = { pickingOrderId: cart.picking_order_id, requestLineId: cart.material_issue_request_line_id };
    const [moved] = await newCarts(tx, owner, { loadQty: cart.cart_load_qty, createdBy: userId }, 1);
    await tx.picking_cart_lot.updateMany({ where: { picking_cart_id: cart.picking_cart_id }, data: { picking_cart_id: moved } });
  }
}
