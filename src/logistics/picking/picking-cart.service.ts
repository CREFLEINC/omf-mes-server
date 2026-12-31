import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { recordTerminalWorkerAudit } from '../../audit/terminal-worker-audit';
import type { WriteTransaction } from '../../common/master';
import { PICKING_CART_TARGET } from '../../core/material-issue/picking-cart';
import { PrismaService } from '../../prisma/prisma.service';
import { LogisticsWriteActor } from '../logistics-write-actor';
import { cartsById, PickingCartView } from './picking-cart-view';
import { stateLocked } from './whole-lot/whole-lot-order';

/** 피킹 대차의 조회와 마감(사용자 승인 2026-12-31) — 라벨을 출고 전에 찍고 그 라벨을 스캔한다. */
@Injectable()
export class PickingCartService {
  constructor(private readonly prisma: PrismaService) {}

  async get(pickingCartId: number, db: Prisma.TransactionClient = this.prisma): Promise<PickingCartView> {
    const [cart] = await cartsById(db, [BigInt(pickingCartId)]);
    if (cart === undefined) throw new NotFoundException('없는 대차입니다.');
    return cart;
  }

  async close(pickingCartId: number, actor: LogisticsWriteActor, transact: WriteTransaction<PickingCartView>): Promise<PickingCartView> {
    return transact(async (tx) => {
      // 피킹 · 피킹 취소 · 라벨 발행과 같은 행을 잠근다 — 마감하는 동안 더 실리지 않는다.
      await tx.$queryRaw`SELECT 1 AS locked FROM logistics.picking_cart WHERE picking_cart_id = ${BigInt(pickingCartId)} FOR UPDATE`;
      const cart = await this.get(pickingCartId, tx);
      assertReady([cart]);
      if (cart.closed || cart.qty >= cart.cartLoadQty) return cart;
      const now = new Date();
      await tx.picking_cart.update({
        where: { picking_cart_id: BigInt(pickingCartId) },
        data: { closed_at: now, updated_at: now, updated_by: actor.appUserId == null ? null : BigInt(actor.appUserId) },
      });
      if (actor.terminalAudit !== undefined) {
        await recordTerminalWorkerAudit(tx, { actor: actor.terminalAudit, targetTypeCode: PICKING_CART_TARGET, targetId: BigInt(pickingCartId), eventTypeCode: 'CLOSE' });
      }
      return this.get(pickingCartId, tx);
    });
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
