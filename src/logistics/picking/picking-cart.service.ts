import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { recordTerminalWorkerAudits } from '../../audit/terminal-worker-audit';
import type { WriteTransaction } from '../../common/master';
import type { components } from '../../contracts/logistics';
import { InventoryPostingService } from '../../core/inventory-posting';
import { PICKING_CART_TARGET } from '../../core/material-issue/picking-cart';
import { lockMaterialPick } from '../../core/material-issue/picking-lock';
import { PrismaService } from '../../prisma/prisma.service';
import { LogisticsWriteActor } from '../logistics-write-actor';
import { gatherCarts } from './cart-gather';
import { CartOwner, ChangedCart, RenumberedCarts, changedCarts, openCarts } from './picking-cart';
import { cartsById, PickingCartView } from './picking-cart-view';
import { PickingPickService, assertMoments } from './picking-pick.service';
import { stateLocked } from './whole-lot/whole-lot-order';

type PickingCartClose = components['schemas']['PickingCartClose'];
/** 마감한 대차와, 모으느라 번호가 바뀐 대차. */
export type ClosedCart = PickingCartView & { changedCarts: ChangedCart[] };

const NOT_FOUND = '없는 대차입니다.';
const TRANSACTION_OPTIONS = { timeout: 15_000, maxWait: 5_000 };

/** 피킹 대차의 조회와 마감(사용자 승인 2026-12-31) — 라벨을 출고 전에 찍고 그 라벨을 스캔한다. */
@Injectable()
export class PickingCartService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly posting: InventoryPostingService,
    private readonly picks: PickingPickService,
  ) {}

  async get(pickingCartId: number, db: Prisma.TransactionClient = this.prisma): Promise<PickingCartView> {
    const [cart] = await cartsById(db, [BigInt(pickingCartId)]);
    if (cart === undefined) throw new NotFoundException(NOT_FOUND);
    return cart;
  }

  /** 마감하면 더 집지 않으므로 덜 찬 대차를 여기서도 모은다(사용자 승인 2027-01-01) — 대신 집을 재고가 없으면 피킹할 때 모이지 않는다. */
  async close(pickingCartId: number, body: PickingCartClose, actor: LogisticsWriteActor, transact: WriteTransaction<ClosedCart>): Promise<ClosedCart> {
    assertMoments(body);
    return transact(async (tx) => {
      const found = await tx.picking_cart.findUnique({ where: { picking_cart_id: BigInt(pickingCartId) }, include: { picking_order: true } });
      if (found === null) throw new NotFoundException(NOT_FOUND);
      const owner = { pickingOrderId: found.picking_order_id, requestLineId: found.material_issue_request_line_id };
      // 피킹 · 피킹 취소 · 대차 출고와 같은 순서(지시서 → 대차)로 잠근다.
      await lockMaterialPick(tx, owner.pickingOrderId);
      await openCarts(tx, owner);
      const cart = await this.get(pickingCartId, tx);
      assertReady([cart]);
      if (cart.qty >= cart.cartLoadQty) return { ...cart, changedCarts: [] };

      const renumbered: RenumberedCarts = new Map();
      const emptied = await gatherCarts(tx, this.posting, this.picks, {
        owner, warehouseId: found.picking_order.warehouse_id, pickingOrderNo: found.picking_order.picking_order_no, moments: body,
        appUserId: actor.appUserId ?? undefined, renumbered,
      });
      await this.closePartial(tx, owner, actor);
      let kept = found.picking_cart_id;
      for (let next: bigint | undefined = kept; next !== undefined; next = renumbered.get(kept) ?? emptied.get(kept)) kept = next;
      return { ...(await this.get(Number(kept), tx)), changedCarts: await changedCarts(tx, renumbered) };
    }, TRANSACTION_OPTIONS);
  }

  private async closePartial(tx: Prisma.TransactionClient, owner: CartOwner, actor: LogisticsWriteActor): Promise<void> {
    const partial = (await openCarts(tx, owner)).filter((cart) => cart.load.greaterThan(0)).map((cart) => cart.cartId);
    const now = new Date();
    const closed = await tx.picking_cart.updateManyAndReturn({
      where: { picking_cart_id: { in: partial }, closed_at: null },
      data: { closed_at: now, updated_at: now, updated_by: actor.appUserId == null ? null : BigInt(actor.appUserId) }, select: { picking_cart_id: true },
    });
    if (actor.terminalAudit !== undefined && closed.length > 0) {
      await recordTerminalWorkerAudits(tx, actor.terminalAudit, closed.map((row) => ({ targetTypeCode: PICKING_CART_TARGET, targetId: row.picking_cart_id, eventTypeCode: 'CLOSE' })));
    }
  }
}

/** 아직 안 나갔고 자재가 실린 대차만 — 마감과 출고가 같이 본다. */
export function assertReady(carts: readonly PickingCartView[]): void {
  for (const cart of carts) {
    if (cart.statusCode === 'ISSUED') throw stateLocked('이미 출고한 대차입니다.');
    if (cart.statusCode === 'VOIDED') throw stateLocked('못 쓰는 대차 라벨입니다. 라벨을 떼고 새 라벨을 붙이세요.');
    if (cart.qty <= 0) throw stateLocked('실은 자재가 없는 대차입니다.');
  }
}
