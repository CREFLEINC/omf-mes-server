import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { recordTerminalWorkerAudit } from '../../audit/terminal-worker-audit';
import { ConflictException, ContractException, ERROR_CODE, ErrorItem, field, one } from '../../common/errors';
import type { WriteTransaction } from '../../common/master';
import type { components } from '../../contracts/logistics';
import { DocumentStateService } from '../../core/document-state';
import { InventoryPostingService } from '../../core/inventory-posting';
import { lockMaterialPick } from '../../core/material-issue/picking-lock';
import { NumberingService } from '../../core/numbering';
import { PrismaService } from '../../prisma/prisma.service';
import { LogisticsWriteActor } from '../logistics-write-actor';
import { cartsById, PickingCartView } from '../picking/picking-cart-view';
import { assertReady } from '../picking/picking-cart.service';
import { assertMoments } from './goods-issue-rules';
import { isDuplicateNo, NUMBER_RETRY } from './goods-issue.service';
import { createIssue } from './issue-create';
import { resolveIssueDestination } from './issue-destination';
import { finalizeIssue } from './issue-finalize';
import { lockIssueLifecycle } from './issue-lifecycle-lock';

type CartIssueInput = components['schemas']['PickingCartIssue'];

const PICKING_ORDER = 'PICKING_ORDER';
const ISSUE_TYPE_PRODUCTION = 'PRODUCTION';
/** 대차 50대까지 한 번에 낸다 — 출고 한 건의 15초보다 넉넉히 준다. */
const TRANSACTION_OPTIONS = { timeout: 30_000, maxWait: 5_000 };

/** 대차 출고(사용자 승인 2026-12-31) — 스캔한 대차마다 묶음 출고 한 건을 만들어 전기한다. 하나라도 못 내면 모두 되돌린다. */
@Injectable()
export class PickingCartIssueService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly posting: InventoryPostingService,
    private readonly documentState: DocumentStateService,
    private readonly numbering: NumberingService,
  ) {}

  async issue(input: CartIssueInput, actor: LogisticsWriteActor, transact: WriteTransaction<{ items: PickingCartView[] }>): Promise<{ items: PickingCartView[] }> {
    const errors: ErrorItem[] = [];
    assertMoments(input, errors);
    if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
    const ids = input.pickingCartIds.map(BigInt);
    if (new Set(ids).size < ids.length) throw one(field('pickingCartIds', ERROR_CODE.INVALID, '같은 대차를 두 번 스캔했습니다.'));
    const carts = await this.prisma.picking_cart.findMany({
      where: { picking_cart_id: { in: ids } }, select: { picking_cart_id: true, picking_order: { select: { picking_order_id: true, warehouse: { select: { plant_id: true } } } } },
    });
    if (carts.length < ids.length) throw one(field('pickingCartIds', ERROR_CODE.INVALID, '없는 대차입니다.'));
    const plantOf = new Map(carts.map((cart) => [cart.picking_cart_id, cart.picking_order.warehouse.plant_id]));
    const orderIds = [...new Set(carts.map((cart) => cart.picking_order.picking_order_id))].sort((a, b) => (a < b ? -1 : 1));

    for (let attempt = 0; ; attempt += 1) {
      try {
        // ⛔ 채번은 트랜잭션 «밖»이다(P2024). 못 쓴 번호는 결번이다.
        const numbers: string[] = [];
        for (const id of ids) numbers.push(await this.numbering.next('GOODS_ISSUE', plantOf.get(id) ?? null, input.businessDate));
        return await transact((tx) => this.write(tx, ids, orderIds, numbers, input, actor), TRANSACTION_OPTIONS);
      } catch (error) {
        if (!isDuplicateNo(error)) throw error;
        if (attempt >= NUMBER_RETRY) throw new ConflictException('user', '출고번호를 매기지 못했습니다. 다시 시도해 주세요.');
      }
    }
  }

  private async write(
    tx: Prisma.TransactionClient, ids: readonly bigint[], orderIds: readonly bigint[], numbers: readonly string[], input: CartIssueInput, actor: LogisticsWriteActor,
  ): Promise<{ items: PickingCartView[] }> {
    // 피킹 · 피킹 취소 · 요청 닫기와 같은 순서(지시서 → 대차)로 잠근다 — 대차를 먼저 잡으면 서로 기다린다.
    for (const orderId of orderIds) {
      await lockIssueLifecycle(tx, PICKING_ORDER, orderId);
      await lockMaterialPick(tx, orderId);
    }
    await tx.$queryRaw`SELECT 1 AS locked FROM logistics.picking_cart WHERE picking_cart_id = ANY(${[...ids]}::bigint[]) ORDER BY picking_cart_id FOR UPDATE`;
    const carts = await cartsById(tx, ids);
    assertReady(carts);
    const loaded = await tx.picking_cart_lot.findMany({
      where: { picking_cart_id: { in: [...ids] } }, orderBy: { lot_id: 'asc' },
      include: { picking_line: { select: { item_id: true, uom_id: true, location_id: true } } },
    });
    for (const [index, cart] of carts.entries()) {
      const lots = loaded.filter((lot) => lot.picking_cart_id === BigInt(cart.pickingCartId));
      const goodsIssueId = await this.issueCart(tx, cart, lots, numbers[index], input, actor);
      await tx.picking_cart.update({
        where: { picking_cart_id: BigInt(cart.pickingCartId) },
        data: { goods_issue_id: goodsIssueId, updated_at: new Date(), updated_by: actor.appUserId == null ? null : BigInt(actor.appUserId) },
      });
    }
    return { items: await cartsById(tx, ids) };
  }

  private async issueCart(
    tx: Prisma.TransactionClient, cart: PickingCartView, lots: readonly LoadedLot[], goodsIssueNo: string, input: CartIssueInput, actor: LogisticsWriteActor,
  ): Promise<bigint> {
    const lines = lots.map((lot) => ({
      pickingLineId: lot.picking_line_id, itemId: lot.picking_line.item_id, lotId: lot.lot_id, issueQty: lot.qty, uomId: lot.picking_line.uom_id,
      sourceLocationId: lot.picking_line.location_id,
    }));
    const source = {
      issueTypeCode: ISSUE_TYPE_PRODUCTION, sourceDocumentTypeCode: PICKING_ORDER, sourceDocumentId: BigInt(cart.pickingOrderId),
      sourceWarehouseId: BigInt(cart.sourceWarehouse.warehouseId),
    };
    const destination = await resolveIssueDestination(tx, { ...source, lines });
    const header = { ...source, goodsIssueNo, destinationTypeCode: destination.typeCode, destinationId: destination.id };
    const { issue, lines: written } = await createIssue(tx, {
      ...header, issuedAt: new Date(input.issuedAt), bundled: true, createdBy: actor.appUserId == null ? null : BigInt(actor.appUserId), lines,
    });
    await finalizeIssue(tx, this.posting, this.documentState, {
      header: { ...header, goodsIssueId: issue.goods_issue_id }, lines: written, businessDate: input.businessDate, occurredAt: new Date(input.occurredAt),
    }, { kind: 'CART', appUserId: actor.appUserId });
    if (actor.terminalAudit !== undefined) {
      await recordTerminalWorkerAudit(tx, { actor: actor.terminalAudit, targetTypeCode: 'GOODS_ISSUE', targetId: issue.goods_issue_id, eventTypeCode: 'CREATE' });
    }
    return issue.goods_issue_id;
  }
}

type LoadedLot = Prisma.picking_cart_lotGetPayload<{ include: { picking_line: { select: { item_id: true; uom_id: true; location_id: true } } } }>;
